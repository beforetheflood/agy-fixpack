#!/usr/bin/env bun
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HerdrPane, InstalledManifest, SafetyAlert } from "../shared/types.ts";
import { resolveAgyStoreFromHook } from "../core/agy-binding.ts";
import { executeCompactionForPane, tickAgyCompactionMonitor } from "../core/compaction/controller.ts";
import {
  createHerdrBridge,
  type HerdrBridge,
  type HerdrBridgeMode,
} from "../core/herdr-bridge.ts";
import { tickAgyKeepaliveMonitor } from "../core/keepalive.ts";
import { tickAgySafetyMonitor } from "../core/safety-monitor.ts";
import {
  defaultAgyFixpackStateDir,
  initAgyFixpackState,
  unregisterAgyFixpackState,
  type AgyFixpackState,
} from "../core/state.ts";
import { detectCliLang, tr, type CliLang } from "./i18n.ts";

export interface DaemonCliOptions {
  stateDir: string;
  intervalMs: number;
  once: boolean;
  hcBin?: string;
  mode: HerdrBridgeMode;
  logDirs?: string[];
  json: boolean;
  lang: CliLang;
  help: boolean;
}

export interface DaemonTickSummary {
  ok: boolean;
  bridgeMode: string;
  totalPanes: number;
  agyPanes: number;
  skippedNonAgyPanes: number;
  boundAgyPanes: number;
  warmedPanes: string[];
  alerts: SafetyAlert[];
  error?: string;
}

export interface DaemonTickContext {
  store: AgyFixpackState;
  bridge: HerdrBridge;
  stateDir: string;
  now?: () => number;
  random?: () => number;
  logDirs?: readonly string[];
  scanCloudLogs?: boolean;
  resolveSession?: (pane: HerdrPane) => Promise<{ session: string; path: string } | null>;
}

function isSafetyMonitorEnabled(stateDir: string, pluginDir: string, store: AgyFixpackState): boolean {
  const candidates = [
    join(pluginDir, "installed-manifest.json"),
    join(stateDir, "installed-manifest.json"),
    join(stateDir, "agy-fixpack", "installed-manifest.json"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<InstalledManifest>;
      if (typeof parsed.selections?.moduleE?.safetyMonitor === "boolean") {
        return parsed.selections.moduleE.safetyMonitor;
      }
    } catch {
      continue;
    }
  }
  // When no manifest exists (e.g. after full uninstall), stay quiescent if Tier-2 features are disabled.
  const cfg = store.getConfig();
  if (!cfg.autoCompact && !cfg.keepalive.enabled) {
    return false;
  }
  return true;
}

export function parseDaemonArgs(argv: readonly string[]): DaemonCliOptions {
  let stateDir = defaultAgyFixpackStateDir();
  let intervalMs = 15_000;
  let once = false;
  let hcBin: string | undefined;
  let mode: HerdrBridgeMode = "hc-cli";
  const logDirs: string[] = [];
  let json = false;
  let help = false;
  const lang = detectCliLang(argv);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--once") {
      once = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = argv[++i]!;
    } else if (arg.startsWith("--state-dir=")) {
      stateDir = arg.slice("--state-dir=".length);
    } else if (arg === "--interval-ms" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 1_000) intervalMs = Math.floor(parsed);
    } else if (arg.startsWith("--interval-ms=")) {
      const parsed = Number(arg.slice("--interval-ms=".length));
      if (Number.isFinite(parsed) && parsed >= 1_000) intervalMs = Math.floor(parsed);
    } else if (arg === "--hc-bin" && argv[i + 1]) {
      hcBin = argv[++i]!;
    } else if (arg.startsWith("--hc-bin=")) {
      hcBin = arg.slice("--hc-bin=".length);
    } else if (arg === "--mode" && argv[i + 1]) {
      const val = argv[++i]!;
      if (val === "auto" || val === "hc-cli") mode = val;
    } else if (arg.startsWith("--mode=")) {
      const val = arg.slice("--mode=".length);
      if (val === "auto" || val === "hc-cli") mode = val;
    } else if (arg === "--log-dir" && argv[i + 1]) {
      logDirs.push(argv[++i]!);
    } else if (arg.startsWith("--log-dir=")) {
      logDirs.push(arg.slice("--log-dir=".length));
    } else if (arg === "--lang" && argv[i + 1]) {
      i += 1;
    }
  }

  return {
    stateDir,
    intervalMs,
    once,
    hcBin,
    mode,
    logDirs: logDirs.length > 0 ? logDirs : undefined,
    json,
    lang,
    help,
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    return code === "EPERM";
  }
}

export function acquireDaemonLock(lockFile: string): { release: () => void } {
  mkdirSync(dirname(lockFile), { recursive: true });

  const tryCreate = (): boolean => {
    try {
      const fd = openSync(lockFile, "wx");
      try {
        writeSync(fd, `${process.pid} agy-fixpack-daemon\n`);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code !== "EEXIST") throw err;
      return false;
    }
  };

  if (!tryCreate()) {
    let existingPid = 0;
    try {
      const raw = readFileSync(lockFile, "utf8").trim();
      existingPid = Number.parseInt(raw, 10);
    } catch {
      existingPid = 0;
    }

    if (existingPid > 1 && existingPid !== process.pid && isPidAlive(existingPid)) {
      throw new Error(`Another agy-fixpack daemon is already running (pid=${existingPid}, lock=${lockFile}).`);
    }

    let stale = true;
    if (!Number.isFinite(existingPid) || existingPid <= 0) {
      try {
        const ageMs = Date.now() - statSync(lockFile).mtimeMs;
        if (ageMs < 2_000) stale = false;
      } catch {
        stale = true;
      }
    }
    if (!stale) {
      throw new Error(`Lockfile ${lockFile} is currently being initialized by another process.`);
    }
    try {
      rmSync(lockFile, { force: true });
    } catch {}
    if (!tryCreate()) {
      throw new Error(`Failed to acquire agy-fixpack daemon lockfile at ${lockFile}.`);
    }
  }

  let released = false;
  return {
    release(): void {
      if (released) return;
      released = true;
      try {
        if (existsSync(lockFile)) {
          const ownerPid = Number.parseInt(readFileSync(lockFile, "utf8").trim(), 10);
          if (ownerPid === process.pid) {
            rmSync(lockFile, { force: true });
          }
        }
      } catch {
        // Non-fatal on shutdown
      }
    },
  };
}

export async function runDaemonTick(ctx: DaemonTickContext): Promise<DaemonTickSummary> {
  const { store, bridge, stateDir } = ctx;
  const nowFn = ctx.now ?? Date.now;
  const now = nowFn();

  let allPanes: HerdrPane[];
  try {
    allPanes = await bridge.listPanes();
  } catch (err) {
    return {
      ok: false,
      bridgeMode: bridge.mode,
      totalPanes: 0,
      agyPanes: 0,
      skippedNonAgyPanes: 0,
      boundAgyPanes: 0,
      warmedPanes: [],
      alerts: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  store.pruneClosedPanes(new Set(allPanes.map((p) => p.pane_id)));

  const agyPanes = allPanes.filter((pane) => pane.agent === "agy");
  const skippedNonAgyPanes = allPanes.length - agyPanes.length;
  let boundAgyPanes = 0;

  for (const pane of agyPanes) {
    let resolved: { session: string; path: string; cwd?: string | null } | null = null;
    if (ctx.resolveSession) {
      resolved = await ctx.resolveSession(pane).catch(() => null);
    } else {
      const fromHook = resolveAgyStoreFromHook(pane, { stateDir });
      if (fromHook) {
        resolved = { session: fromHook.session, path: fromHook.path, cwd: fromHook.cwd ?? null };
      }
    }
    if (resolved) {
      // agy's SessionStart cwd wins over the pane's launch directory (BD-02 / N3).
      store.observePaneSession(pane.pane_id, resolved.session, resolved.path, resolved.cwd ?? store.getPane(pane.pane_id)?.cwd ?? pane.foreground_cwd ?? pane.cwd);
      boundAgyPanes += 1;
    } else if (store.getPane(pane.pane_id)?.transcriptPath) {
      boundAgyPanes += 1;
    }
  }

  const getPaneStatus = async (paneId: string): Promise<HerdrPane["agent_status"] | null> => {
    try {
      const fresh = await bridge.listPanes();
      return fresh.find((p) => p.pane_id === paneId)?.agent_status ?? null;
    } catch {
      return null;
    }
  };

  if (agyPanes.length > 0) {
    await tickAgyCompactionMonitor(agyPanes, {
      store,
      bridge,
      now: nowFn,
      sendLine: (paneId, line) => bridge.sendPrompt(paneId, line),
      sendCommand: (paneId, cmd) => bridge.sendCommand(paneId, cmd),
      getPaneStatus,
      resolveSession: async (pane) => {
        if (ctx.resolveSession) {
          return (await ctx.resolveSession(pane).catch(() => null))?.session ?? null;
        }
        return resolveAgyStoreFromHook(pane, { stateDir })?.session ?? null;
      },
    });
  }

  const warmedPanes =
    agyPanes.length > 0
      ? await tickAgyKeepaliveMonitor(agyPanes, {
          store,
          bridge,
          now: nowFn,
          random: ctx.random,
          sendPing: (paneId, text) => bridge.sendPrompt(paneId, text),
          idleCompact: (pane) =>
            executeCompactionForPane(pane, {
              manual: false,
              deps: {
                store,
                bridge,
                now: nowFn,
                sendLine: (paneId, line) => bridge.sendPrompt(paneId, line),
                sendCommand: (paneId, cmd) => bridge.sendCommand(paneId, cmd),
                getPaneStatus,
              },
            }),
        })
      : [];

  let alerts: SafetyAlert[] = [];
  if (isSafetyMonitorEnabled(stateDir, store.pluginDir, store)) {
    alerts = tickAgySafetyMonitor(agyPanes, store, now, {
      scanCloudLogs: ctx.scanCloudLogs ?? true,
      logDirs: ctx.logDirs,
    });
  }

  store.save();

  return {
    ok: true,
    bridgeMode: bridge.mode,
    totalPanes: allPanes.length,
    agyPanes: agyPanes.length,
    skippedNonAgyPanes,
    boundAgyPanes,
    warmedPanes,
    alerts,
  };
}

function printHelp(lang: CliLang): void {
  console.log(
    tr(
      lang,
      `agy-fixpack standalone headless daemon (Tier 2 — zero Ovis UI required)

Usage:
  agy-fixpack daemon [options]

Options:
  --state-dir <dir>     State directory (default: $AGY_FIXPACK_STATE_DIR or ~/.local/state/agy-fixpack)
  --interval-ms <ms>    Poll interval in milliseconds (default: 15000, min: 1000)
  --once                Run one monitor cycle and exit
  --hc-bin <path>       Explicit path to hc / herdr-core binary
  --log-dir <dir>       Override Antigravity log dir for safety scan (repeatable)
  --lang <en|zh>        Output language (auto-detected from OS locale by default)
  --json                Emit machine-readable JSON tick summary
  -h, --help            Show this help message
`,
      `agy-fixpack 独立后台守护进程（Tier 2 —— 无需 Ovis 界面）

用法：
  agy-fixpack daemon [选项]

选项：
  --state-dir <dir>     状态目录（默认：$AGY_FIXPACK_STATE_DIR 或 ~/.local/state/agy-fixpack）
  --interval-ms <ms>    轮询间隔毫秒数（默认：15000，最小：1000）
  --once                执行单次巡检后退出
  --hc-bin <path>       指定 hc / herdr-core 可执行文件路径
  --log-dir <dir>       指定用于安全扫描的 Antigravity 日志目录（可重复）
  --lang <en|zh>        输出语言（默认按系统语言自动切换）
  --json                输出机器可读的 JSON 巡检摘要
  -h, --help            显示此帮助信息
`,
    ),
  );
}

export async function runDaemonCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const opts = parseDaemonArgs(argv);
  if (opts.help) {
    printHelp(opts.lang);
    return 0;
  }

  const store = initAgyFixpackState(opts.stateDir);
  const lockFile = join(store.pluginDir, "daemon.pid");
  let lock: { release: () => void };
  try {
    lock = acquireDaemonLock(lockFile);
  } catch (err) {
    unregisterAgyFixpackState(opts.stateDir, store);
    console.error(`[agy-fixpack:daemon] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let bridge: HerdrBridge;
  try {
    bridge = createHerdrBridge({
      mode: opts.mode,
      hcBin: opts.hcBin,
    });
  } catch (err) {
    lock.release();
    unregisterAgyFixpackState(opts.stateDir, store);
    console.error(
      tr(
        opts.lang,
        `[agy-fixpack:daemon] ${err instanceof Error ? err.message : String(err)}`,
        `[agy-fixpack:daemon] 初始化终端桥接失败：${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    return 1;
  }

  const logSummary = (summary: DaemonTickSummary): void => {
    if (opts.json) {
      console.log(JSON.stringify(summary));
      return;
    }
    if (!summary.ok) {
      console.error(
        tr(
          opts.lang,
          `[agy-fixpack:daemon] tick error (${summary.bridgeMode}): ${summary.error ?? "unknown"}`,
          `[agy-fixpack:daemon] 巡检失败 (${summary.bridgeMode})：${summary.error ?? "未知错误"}`,
        ),
      );
      return;
    }
    if (opts.once || summary.warmedPanes.length > 0 || summary.alerts.length > 0) {
      console.log(
        tr(
          opts.lang,
          `[agy-fixpack:daemon] mode=${summary.bridgeMode} panes=${summary.totalPanes} agy=${summary.agyPanes} bound=${summary.boundAgyPanes} skipped=${summary.skippedNonAgyPanes} warmed=${summary.warmedPanes.length} alerts=${summary.alerts.length}`,
          `[agy-fixpack:daemon] 模式=${summary.bridgeMode} 终端=${summary.totalPanes} agy=${summary.agyPanes} 已绑定=${summary.boundAgyPanes} 已跳过=${summary.skippedNonAgyPanes} 已保活=${summary.warmedPanes.length} 告警=${summary.alerts.length}`,
        ),
      );
    }
  };

  if (opts.once) {
    try {
      const summary = await runDaemonTick({
        store,
        bridge,
        stateDir: opts.stateDir,
        logDirs: opts.logDirs,
      });
      logSummary(summary);
      return summary.ok ? 0 : 1;
    } finally {
      store.save(true);
      unregisterAgyFixpackState(opts.stateDir, store);
      lock.release();
    }
  }

  return new Promise<number>((resolveExit) => {
    let stopped = false;
    let inFlight: Promise<void> | null = null;

    const executeTick = (): void => {
      if (stopped || inFlight) return;
      inFlight = (async () => {
        try {
          const summary = await runDaemonTick({
            store,
            bridge,
            stateDir: opts.stateDir,
            logDirs: opts.logDirs,
          });
          logSummary(summary);
          store.recordDaemonHeartbeat(opts.intervalMs);
          store.save();
        } catch (err) {
          console.error(
            tr(
              opts.lang,
              `[agy-fixpack:daemon] unexpected tick failure: ${err instanceof Error ? err.message : String(err)}`,
              `[agy-fixpack:daemon] 巡检异常：${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        } finally {
          inFlight = null;
        }
      })();
    };

    const timer = setInterval(executeTick, opts.intervalMs);

    const shutdown = (signal: string): void => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      try {
        store.clearDaemonHeartbeat();
        store.save(true);
      } catch {}
      if (!opts.json) {
        console.log(
          tr(
            opts.lang,
            `[agy-fixpack:daemon] received ${signal}, shutting down cleanly...`,
            `[agy-fixpack:daemon] 收到信号 ${signal}，正在安全退出...`,
          ),
        );
      }
      const finalize = (): void => {
        store.save(true);
        unregisterAgyFixpackState(opts.stateDir, store);
        lock.release();
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
        resolveExit(0);
      };
      if (inFlight) {
        void inFlight.finally(finalize);
      } else {
        finalize();
      }
    };

    const onSigInt = (): void => shutdown("SIGINT");
    const onSigTerm = (): void => shutdown("SIGTERM");
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    if (!opts.json) {
      console.log(
        tr(
          opts.lang,
          `[agy-fixpack:daemon] started pid=${process.pid} mode=${bridge.mode} interval=${opts.intervalMs}ms stateDir=${opts.stateDir}`,
          `[agy-fixpack:daemon] 已启动 pid=${process.pid} 模式=${bridge.mode} 间隔=${opts.intervalMs}ms 状态目录=${opts.stateDir}`,
        ),
      );
    }
    executeTick();
  });
}

export { runDaemonCli as runDaemonMain };

if (import.meta.main) {
  runDaemonCli().then((code) => {
    process.exit(code);
  });
}
