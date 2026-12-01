import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Tag written after the pid in `daemon.pid` so the file is recognisable as ours. */
export const DAEMON_PID_TAG = "agy-fixpack-daemon";

/**
 * Graceful stop request. Windows has no catchable SIGTERM (`process.kill` is TerminateProcess), so the installer
 * writes this file and the daemon shuts down cleanly (heartbeat cleared, state saved) when it sees its own pid in it.
 * Writing it is harmless when the pid in `daemon.pid` belongs to some other process.
 */
export function daemonStopFilePath(pluginDir: string): string {
  return join(pluginDir, "daemon.stop");
}

export function daemonPidFilePath(pluginDir: string): string {
  return join(pluginDir, "daemon.pid");
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string } | null)?.code === "EPERM";
  }
}

/** Command line of a running process, or null when it cannot be read (no permission, WMI timeout, gone). */
export function readProcessCommandLine(pid: number, platform: NodeJS.Platform = process.platform): string | null {
  try {
    if (platform === "win32") {
      const r = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`],
        { encoding: "utf8", timeout: 12_000, windowsHide: true },
      );
      if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
      return null;
    }
    const r = spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8", timeout: 2500, windowsHide: true });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  } catch {
    // non-fatal
  }
  return null;
}

/** The daemon always runs as `<bun|node> … agy-fixpack… daemon …`. */
export function commandLineLooksLikeDaemon(cmdLine: string): boolean {
  const lower = cmdLine.toLowerCase();
  return lower.includes("agy-fixpack") && /(?:^|[\s"'\\/])daemon(?:\.ts|\.mjs|\.js)?(?:$|[\s"'])/.test(lower);
}

export function parseDaemonPidFile(raw: string): { pid: number; tagged: boolean } {
  const pid = Number.parseInt(raw.trim(), 10);
  return { pid: Number.isSafeInteger(pid) ? pid : 0, tagged: raw.includes(DAEMON_PID_TAG) };
}

/** True when `state.json` holds a recent heartbeat written by `pid` (the daemon records one after every tick). */
export function hasFreshDaemonHeartbeat(pluginDir: string, pid: number, nowMs: number = Date.now()): boolean {
  try {
    const file = join(pluginDir, "state.json");
    if (!existsSync(file)) return false;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { daemon?: { pid?: unknown; heartbeatAtMs?: unknown; intervalMs?: unknown } | null };
    const hb = parsed.daemon;
    if (!hb || hb.pid !== pid || typeof hb.heartbeatAtMs !== "number") return false;
    const intervalMs = typeof hb.intervalMs === "number" && hb.intervalMs > 0 ? hb.intervalMs : 15_000;
    const age = nowMs - hb.heartbeatAtMs;
    return age >= -60_000 && age <= Math.max(3 * intervalMs, 60_000);
  } catch {
    return false;
  }
}

export type DaemonPidVerdict =
  /** No such process. */
  | "dead"
  /** Proven to be an agy-fixpack daemon (command line or fresh heartbeat). */
  | "daemon"
  /** Proven to be some other process (recycled pid): the pid file is stale. */
  | "other"
  /** Alive but identity cannot be established (command line unreadable). */
  | "unknown";

export interface DaemonPidProbe {
  isAlive?: (pid: number) => boolean;
  readCommandLine?: (pid: number) => string | null;
  /** Plugin dir whose state.json heartbeat may vouch for the pid (cheap, avoids spawning PowerShell on Windows). */
  pluginDir?: string;
  now?: () => number;
}

export function probeDaemonPid(pid: number, probe: DaemonPidProbe = {}): DaemonPidVerdict {
  const isAlive = probe.isAlive ?? isPidAlive;
  if (!Number.isSafeInteger(pid) || pid <= 1 || !isAlive(pid)) return "dead";
  if (probe.pluginDir && hasFreshDaemonHeartbeat(probe.pluginDir, pid, (probe.now ?? Date.now)())) return "daemon";
  const cmdLine = (probe.readCommandLine ?? ((p: number) => readProcessCommandLine(p)))(pid);
  if (cmdLine === null) return "unknown";
  return commandLineLooksLikeDaemon(cmdLine) ? "daemon" : "other";
}
