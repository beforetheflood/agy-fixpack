#!/usr/bin/env bun
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HerdrPane, InstalledManifest, SafetyAlert } from "../shared/types.ts";
import { resolveAgyStoreFromHook } from "../core/agy-binding.ts";
import { executeCompactionForPane, tickAgyTelemetry } from "../core/compaction/controller.ts";
import { reapOrphanedPanes } from "../core/owned-panes.ts";
import {
  createHerdrBridge,
  type HerdrBridge,
  type HerdrBridgeMode,
} from "../core/herdr-bridge.ts";
import { tickAgyKeepaliveMonitor } from "../core/keepalive.ts";
import { tickAgySafetyMonitor } from "../core/safety-monitor.ts";
import {
  DAEMON_PID_TAG,
  daemonStopFilePath,
  parseDaemonPidFile,
  probeDaemonPid,
  type DaemonPidVerdict,
} from "../core/daemon-pid.ts";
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
  /** Poll interval of the running daemon; keepalive uses it to tell a normally late tick from a sleep/wake gap. */
  tickIntervalMs?: number;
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

export interface DaemonLockOptions {
  /** Identity probe for the pid found in an existing lock file (injectable for tests). */
  probe?: (pid: number) => DaemonPidVerdict;
  now?: () => number;
}

/** A live pid whose identity cannot be read is treated as a starting daemon only while its lock file is this young. */
const UNVERIFIED_LOCK_GRACE_MS = 60_000;
/** A reclaim marker older than this was left behind by a crashed process. */
const STALE_RECLAIM_MS = 10_000;

export function acquireDaemonLock(lockFile: string, options: DaemonLockOptions = {}): { release: () => void } {
  mkdirSync(dirname(lockFile), { recursive: true });
  const nowFn = options.now ?? Date.now;
  const probe = options.probe ?? ((pid: number) => probeDaemonPid(pid, { pluginDir: dirname(lockFile) }));

  const tryCreate = (file: string, content: string): boolean => {
    try {
      const fd = openSync(file, "wx");
      try {
        writeSync(fd, content);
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
  const lockContent = `${process.pid} ${DAEMON_PID_TAG}\n`;

  /** Throws when the current lock holder must be respected; returns normally when the lock is stale. */
  const assertLockIsStale = (): void => {
    let raw = "";
    try {
      raw = readFileSync(lockFile, "utf8");
    } catch {
      return; // vanished: stale by definition
    }
    const { pid: existingPid } = parseDaemonPidFile(raw);
    let lockAgeMs = Number.POSITIVE_INFINITY;
    try {
      lockAgeMs = nowFn() - statSync(lockFile).mtimeMs;
    } catch {}

    if (existingPid <= 0) {
      if (lockAgeMs < 2_000) throw new Error(`Lockfile ${lockFile} is currently being initialized by another process.`);
      return;
    }
    if (existingPid === process.pid) return;
    const verdict = probe(existingPid);
    if (verdict === "daemon") {
      throw new Error(`Another agy-fixpack daemon is already running (pid=${existingPid}, lock=${lockFile}).`);
    }
    if (verdict === "unknown" && lockAgeMs < UNVERIFIED_LOCK_GRACE_MS) {
      throw new Error(`Another agy-fixpack daemon may be starting (pid=${existingPid}, lock=${lockFile}).`);
    }
    // "dead", "other" (recycled pid) or an old unverifiable lock: stale.
  };

  if (!tryCreate(lockFile, lockContent)) {
    assertLockIsStale();
    // Reclaim under a separate marker so two daemons that both saw the same stale lock cannot delete each other's
    // fresh lock (check-then-delete race): only the marker holder may replace it, after re-checking staleness.
    const reclaimFile = `${lockFile}.reclaim`;
    if (!tryCreate(reclaimFile, lockContent)) {
      let reclaimAgeMs = 0;
      try {
        reclaimAgeMs = nowFn() - statSync(reclaimFile).mtimeMs;
      } catch {}
      if (reclaimAgeMs < STALE_RECLAIM_MS) {
        throw new Error(`Another process is reclaiming the agy-fixpack daemon lock (${lockFile}).`);
      }
      try { rmSync(reclaimFile, { force: true }); } catch {}
      if (!tryCreate(reclaimFile, lockContent)) {
        throw new Error(`Another process is reclaiming the agy-fixpack daemon lock (${lockFile}).`);
      }
    }
    try {
      assertLockIsStale();
      try {
        rmSync(lockFile, { force: true });
      } catch {}
      if (!tryCreate(lockFile, lockContent)) {
        throw new Error(`Failed to acquire agy-fixpack daemon lockfile at ${lockFile}.`);
      }
    } finally {
      try { rmSync(reclaimFile, { force: true }); } catch {}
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
      // agy's SessionStart cwd wins over the pane's launch directory.
      store.observePaneSession(pane.pane_id, resolved.session, resolved.path, resolved.cwd ?? store.getPane(pane.pane_id)?.cwd ?? pane.foreground_cwd ?? pane.cwd);
      boundAgyPanes += 1;
    } else if (store.getPane(pane.pane_id)?.transcriptPath) {
      boundAgyPanes += 1;
    }
  }

  // Panes the wrapper opened in a terminal that is gone (wrapper killed before it could end them).
  if (bridge.endPane) {
    const endPane = bridge.endPane.bind(bridge);
    await reapOrphanedPanes(store.pluginDir, new Set(allPanes.map((p) => p.pane_id)), endPane).catch(() => []);
  }

  if (agyPanes.length > 0) tickAgyTelemetry(agyPanes, { store });

  const compactionDeps = {
    store,
    bridge,
    now: nowFn,
    sendCommand: (paneId: string, cmd: string) => bridge.sendCommand(paneId, cmd),
  };

  const warmedPanes =
    agyPanes.length > 0
      ? await tickAgyKeepaliveMonitor(agyPanes, {
          store,
          bridge,
          now: nowFn,
          random: ctx.random,
          tickIntervalMs: ctx.tickIntervalMs,
          sendPing: (paneId, text) => bridge.sendPrompt(paneId, text),
          idleCompact: (pane) => executeCompactionForPane(pane, { manual: false, deps: compactionDeps }),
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
      `agy-fixpack background daemon (Tier 2: keepalive, Idle-to-Compact and safety monitoring for agy panes in herdr)

Usage:
  agy-fixpack daemon [options]           Run the daemon in the foreground
  agy-fixpack daemon status|stop|restart Check, stop or restart the background daemon (restart after updating
                                         agy-fixpack: a running daemon keeps the code it started with)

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
      `agy-fixpack 后台守护进程（Tier 2：为 herdr 中的 agy 窗格提供缓存保活、空闲后压缩和安全监控）

用法：
  agy-fixpack daemon [选项]              在前台运行守护进程
  agy-fixpack daemon status|stop|restart 查看、停止或重启后台守护进程（更新 agy-fixpack 后请重启：
                                         运行中的守护进程会一直使用它启动时的代码）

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

/** `agy-fixpack daemon stop|restart|status`: control the running daemon instead of starting one in the foreground. */
export async function runDaemonControl(action: "stop" | "restart" | "status", argv: readonly string[]): Promise<number> {
  const opts = parseDaemonArgs(argv);
  const { resolveAgyFixpackPluginDir } = await import("../core/state.ts");
  const pluginDir = resolveAgyFixpackPluginDir(opts.stateDir);
  const pidFile = join(pluginDir, "daemon.pid");
  const readPid = (): number => {
    try { return parseDaemonPidFile(readFileSync(pidFile, "utf8")).pid; } catch { return 0; }
  };
  if (action === "status") {
    const pid = readPid();
    const verdict = pid > 0 ? probeDaemonPid(pid, { pluginDir }) : "dead";
    if (verdict === "dead") {
      console.log(tr(opts.lang, "[agy-fixpack:daemon] not running", "[agy-fixpack:daemon] 未运行"));
      return 1;
    }
    console.log(tr(opts.lang, `[agy-fixpack:daemon] running, pid ${pid}${verdict === "daemon" ? "" : " (no recent heartbeat)"}`, `[agy-fixpack:daemon] 运行中，pid ${pid}${verdict === "daemon" ? "" : "（近期没有心跳）"}`));
    return 0;
  }
  const installer = await import("./installer.ts");
  if (action === "stop") {
    const r = installer.stopRunningDaemonIfAny(opts.stateDir);
    if (r.stillRunningPid !== null) {
      console.error(tr(opts.lang, `[agy-fixpack:daemon] pid ${r.stillRunningPid} did not stop`, `[agy-fixpack:daemon] pid ${r.stillRunningPid} 没有停止`));
      return 1;
    }
    console.log(r.stoppedPid !== null
      ? tr(opts.lang, `[agy-fixpack:daemon] stopped pid ${r.stoppedPid}`, `[agy-fixpack:daemon] 已停止 pid ${r.stoppedPid}`)
      : tr(opts.lang, "[agy-fixpack:daemon] not running", "[agy-fixpack:daemon] 未运行"));
    return 0;
  }
  // restart: also starts a daemon when none was running.
  const r = installer.restartRunningDaemon(opts.stateDir);
  if (r.stillRunningPid !== null) {
    console.error(tr(opts.lang, `[agy-fixpack:daemon] pid ${r.stillRunningPid} did not stop`, `[agy-fixpack:daemon] pid ${r.stillRunningPid} 没有停止`));
    return 1;
  }
  let started = r.started;
  if (r.stoppedPid === null) {
    const { daemonEnv, defaultEnsureBackgroundDaemon } = await import("../core/agy-wrapper.ts");
    const { resolve } = await import("node:path");
    started = defaultEnsureBackgroundDaemon(opts.stateDir, pluginDir, resolve(import.meta.dir, "..", ".."), daemonEnv(process.env));
  }
  if (!started) {
    console.error(tr(opts.lang, "[agy-fixpack:daemon] could not start a new daemon", "[agy-fixpack:daemon] 无法启动新的守护进程"));
    return 1;
  }
  console.log(r.stoppedPid !== null
    ? tr(opts.lang, `[agy-fixpack:daemon] restarted (old pid ${r.stoppedPid})`, `[agy-fixpack:daemon] 已重启（旧 pid ${r.stoppedPid}）`)
    : tr(opts.lang, "[agy-fixpack:daemon] started", "[agy-fixpack:daemon] 已启动"));
  return 0;
}

export async function runDaemonCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const sub = argv[0];
  if (sub === "stop" || sub === "restart" || sub === "status") return runDaemonControl(sub, argv.slice(1));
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
        tickIntervalMs: opts.intervalMs,
      });
      logSummary(summary);
      // An Idle-to-Compact started by this tick runs in the background; wait for its CHECKPOINT.
      await store.drainInFlightCompactions();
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
            tickIntervalMs: opts.intervalMs,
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
    const stopFile = daemonStopFilePath(store.pluginDir);
    const stopRequested = (): boolean => {
      try {
        if (!existsSync(stopFile)) return false;
        const { pid } = parseDaemonPidFile(readFileSync(stopFile, "utf8"));
        // Only honour a request addressed to this process (or an unaddressed one); a leftover for an older pid is
        // removed so it can never stop a later daemon.
        if (pid > 0 && pid !== process.pid) {
          rmSync(stopFile, { force: true });
          return false;
        }
        rmSync(stopFile, { force: true });
        return true;
      } catch {
        return false;
      }
    };
    // Remove a stale request left over from a previous daemon before polling starts.
    try {
      if (existsSync(stopFile) && parseDaemonPidFile(readFileSync(stopFile, "utf8")).pid !== process.pid) {
        rmSync(stopFile, { force: true });
      }
    } catch {}
    const stopPoller = setInterval(() => {
      if (stopRequested()) shutdown("stop request");
    }, 1_000);

    const shutdown = (signal: string): void => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      clearInterval(stopPoller);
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
        store.clearDaemonHeartbeat();
        store.save(true);
        unregisterAgyFixpackState(opts.stateDir, store);
        lock.release();
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
        resolveExit(0);
      };
      // Let the current tick and any native /compact it started finish first.
      void (async () => {
        try {
          if (inFlight) await inFlight;
          await store.drainInFlightCompactions();
        } catch {}
        finalize();
      })();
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
