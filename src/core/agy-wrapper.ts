import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { clampContextCap, type AgyFixpackConfig, type InstalledManifest } from "../shared/types.ts";
import { daemonPidFilePath, parseDaemonPidFile, probeDaemonPid, type DaemonPidVerdict } from "./daemon-pid.ts";
import { resolveHcBinary } from "./herdr-bridge.ts";
import { forgetOwnedPane, recordOwnedPane } from "./owned-panes.ts";
import { defaultShimDir, resolveRealAgyBinary } from "./shim-manager.ts";
import { AgyFixpackState, defaultAgyFixpackStateDir } from "./state.ts";
import { planWindowsBatchSpawn, quoteWindowsBatchArg } from "./windows-batch.ts";

export const AGY_META_SUBCOMMANDS = new Set([
  "acp",
  "agent",
  "agents",
  "changelog",
  "conversations",
  "help",
  "install",
  "mcp",
  "mic-serve",
  "models",
  "plugin",
  "plugins",
  "remote-control",
  "update",
]);

const FLAGS_WITH_VALUE = new Set([
  "--add-dir",
  "--agent",
  "--conversation",
  "-r",
  "--resume",
  "--effort",
  "-i",
  "--prompt-interactive",
  "--input-format",
  "--json-schema",
  "--log-file",
  "--mode",
  "--model",
  "--output-format",
  "-p",
  "--print",
  "--prompt",
  "--print-timeout",
  "--project",
  "--settings",
]);

const PRINT_FLAGS = new Set(["-p", "--print", "--prompt"]);
const CONVERSATION_FLAGS = new Set(["--conversation", "-r", "--resume"]);

export type AgyInvocationRoute =
  | "meta-bypass"
  | "in-herdr-interactive"
  | "plain-tty-interactive"
  | "headless-print";

export interface AgyInvocationClassification {
  route: AgyInvocationRoute;
  reason: string;
  subcommand: string | null;
  headlessPrompt: string | null;
  conversationId: string | null;
  conversationFlag: string | null;
  inHerdr: boolean;
  herdrTerminalId: string | null;
}

export interface SpawnInheritResult {
  exitCode: number;
}

export interface SpawnCaptureResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface AgyWrapperDeps {
  env?: Record<string, string | undefined>;
  cwd?: string;
  home?: string;
  stateDir?: string;
  shimDir?: string;
  repoRoot?: string;
  platform?: NodeJS.Platform;
  isTTY?: boolean;
  resolveRealAgy?: () => string | null;
  resolveHc?: () => string | null;
  ensureDaemon?: (stateDir: string, env: Record<string, string | undefined>) => boolean;
  spawnInherit?: (cmd: string[], opts: { cwd: string; env: Record<string, string | undefined> }) => Promise<SpawnInheritResult>;
  spawnCapture?: (cmd: string[], opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs?: number }) => Promise<SpawnCaptureResult>;
  now?: () => number;
  /** Command that starts this wrapper again; the plain-terminal path runs it inside the new herdr pane. */
  selfCommand?: string[];
  /** Signals that end the pane this wrapper created (terminal closed, wrapper killed). */
  onEndSignal?: (handler: () => void) => () => void;
}

/**
 * Classifies an `agy` CLI invocation into one of 4 deterministic Tier-2 routing paths:
 * 1. `meta-bypass`: bypass env, `-h`/`--help`/`-v`/`--version`, meta subcommands, or non-TTY without `-p`.
 * 2. `headless-print`: `-p`/`--print`/`--prompt` (no herdr; agy compacts natively at the configured cap).
 * 3. `in-herdr-interactive`: interactive inside existing `herdr` (`HC_TERMINAL_ID`/`HERDR_PANE_ID`/`HERDR_TERMINAL_ID`): runs agy in that pane.
 * 4. `plain-tty-interactive`: interactive in plain terminal -> auto-host in `hc` + `hc attach`.
 */
export function classifyAgyInvocation(
  argv: readonly string[],
  options: { env?: Record<string, string | undefined>; isTTY?: boolean } = {},
): AgyInvocationClassification {
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const herdrTerminalId =
    env["HC_TERMINAL_ID"]?.trim() ||
    env["HERDR_PANE_ID"]?.trim() ||
    env["HERDR_TERMINAL_ID"]?.trim() ||
    null;
  const inHerdr = Boolean(herdrTerminalId);

  let subcommand: string | null = null;
  let hasMetaFlag = false;
  let hasPrintFlag = false;
  let headlessPrompt: string | null = null;
  let conversationId: string | null = null;
  let conversationFlag: string | null = null;
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && isFlagShaped(arg)) {
      if (arg === "-h" || arg === "--help" || arg === "-v" || arg === "--version") {
        hasMetaFlag = true;
        continue;
      }

      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const flag = arg.slice(0, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (PRINT_FLAGS.has(flag)) {
          hasPrintFlag = true;
          headlessPrompt = val;
        } else if (CONVERSATION_FLAGS.has(flag)) {
          conversationFlag = flag;
          conversationId = val;
        }
        continue;
      }

      if (PRINT_FLAGS.has(arg)) {
        hasPrintFlag = true;
        continue;
      }

      if (CONVERSATION_FLAGS.has(arg)) {
        conversationFlag = arg;
        if (argv[i + 1] !== undefined) {
          conversationId = argv[++i]!;
        }
        continue;
      }

      if (FLAGS_WITH_VALUE.has(arg) && argv[i + 1] !== undefined) {
        i += 1;
      }
      continue;
    }

    // First positional token
    if (subcommand === null && !hasPrintFlag && !afterDoubleDash) {
      subcommand = arg;
    }
  }
  if (hasPrintFlag && headlessPrompt === null) {
    const loc = locateHeadlessPrompt(argv);
    if (loc.promptIndex >= 0) headlessPrompt = argv[loc.promptIndex]!;
  }

  if (env["AGY_FIXPACK_BYPASS"] === "1") {
    return {
      route: "meta-bypass",
      reason: "AGY_FIXPACK_BYPASS=1",
      subcommand,
      headlessPrompt,
      conversationId,
      conversationFlag,
      inHerdr,
      herdrTerminalId,
    };
  }

  if (hasMetaFlag) {
    return {
      route: "meta-bypass",
      reason: "meta-flag",
      subcommand,
      headlessPrompt,
      conversationId,
      conversationFlag,
      inHerdr,
      herdrTerminalId,
    };
  }

  if (subcommand && AGY_META_SUBCOMMANDS.has(subcommand)) {
    return {
      route: "meta-bypass",
      reason: `subcommand:${subcommand}`,
      subcommand,
      headlessPrompt,
      conversationId,
      conversationFlag,
      inHerdr,
      herdrTerminalId,
    };
  }

  if (hasPrintFlag) {
    return {
      route: "headless-print",
      reason: "print-mode",
      subcommand,
      headlessPrompt,
      conversationId,
      conversationFlag,
      inHerdr,
      herdrTerminalId,
    };
  }

  if (inHerdr) {
    return {
      route: "in-herdr-interactive",
      reason: `existing-herdr:${herdrTerminalId}`,
      subcommand,
      headlessPrompt,
      conversationId,
      conversationFlag,
      inHerdr,
      herdrTerminalId,
    };
  }

  if (isTTY) {
    return {
      route: "plain-tty-interactive",
      reason: "plain-tty",
      subcommand,
      headlessPrompt,
      conversationId,
      conversationFlag,
      inHerdr,
      herdrTerminalId,
    };
  }

  return {
    route: "meta-bypass",
    reason: "non-tty-passthrough",
    subcommand,
    headlessPrompt,
    conversationId,
    conversationFlag,
    inHerdr,
    herdrTerminalId,
  };
}

/**
 * Option-shaped tokens (`-c`, `--sandbox`, `--model=x`). Anything else that merely starts with "-"
 * (`- fix A`, `-- notes`, `-1 is wrong`) is text, e.g. a headless prompt.
 */
function isFlagShaped(arg: string): boolean {
  return arg === "--" || /^--?[A-Za-z][A-Za-z0-9_-]*(?:=[\s\S]*)?$/.test(arg);
}

/**
 * Finds the headless prompt token in `argv`: the value right after `-p`/`--print`/`--prompt` unless that is
 * an option, otherwise the first positional after the print flag, otherwise the first positional before it
 * (`agy "task" -p`). `promptIndex` is -1 when the prompt is inline (`--print=task`) or absent.
 */
function locateHeadlessPrompt(argv: readonly string[]): { printIndex: number; promptIndex: number; inline: boolean } {
  let printIndex = -1;
  let promptIndex = -1;
  let inline = false;
  const positionals: number[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash || !isFlagShaped(arg)) {
      positionals.push(i);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      if (printIndex < 0 && PRINT_FLAGS.has(arg.slice(0, eqIdx))) {
        printIndex = i;
        inline = true;
      }
      continue;
    }
    if (PRINT_FLAGS.has(arg)) {
      if (printIndex >= 0) continue;
      printIndex = i;
      const next = argv[i + 1];
      if (next !== undefined && !isFlagShaped(next)) {
        promptIndex = i + 1;
        i += 1;
      }
      continue;
    }
    if ((FLAGS_WITH_VALUE.has(arg) || CONVERSATION_FLAGS.has(arg)) && argv[i + 1] !== undefined) {
      i += 1;
    }
  }
  if (printIndex >= 0 && !inline && promptIndex < 0 && positionals.length > 0) {
    promptIndex = positionals.find((idx) => idx > printIndex) ?? positionals[0]!;
  }
  return { printIndex, promptIndex, inline };
}

// AGY_FIXPACK_BYPASS is per-invocation: a long-lived process (daemon, herdr server) that inherited it would pass it
// on to every pane it hosts and silently disable the wrapper there.
const PANE_IDENTITY_ENV = ["AGY_FIXPACK_BYPASS", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_PANE_ID", "HERDR_PANE_ID", "HERDR_TERMINAL_ID", "HC_SESSION", "AGY_FIXPACK_HEADLESS_CAP", "AGY_FIXPACK_HEADLESS_SENTINEL", "AGY_FIXPACK_SESSION_FILE"];

// Settings that only describe the terminal the wrapper was started from. The herdr server outlives that terminal and
// hands its environment to every pane it hosts later, so one `NO_COLOR=1` shell would strip colours from all of them.
const TERMINAL_LOCAL_ENV = ["NO_COLOR", "FORCE_COLOR", "CLICOLOR", "CLICOLOR_FORCE"];

/** Environment for `hc server start` / `hc run` / `hc attach`: no bypass marker and no terminal-local settings. */
export function herdrHostEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  delete out["AGY_FIXPACK_BYPASS"];
  for (const k of TERMINAL_LOCAL_ENV) delete out[k];
  // agy runs its tool commands with TERM=dumb; a server started from there would give every pane a dumb terminal.
  if (out["TERM"] === "dumb") delete out["TERM"];
  return out;
}

export function daemonEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out = cleanEnv(env);
  for (const k of PANE_IDENTITY_ENV) delete out[k];
  return out;
}

function cleanEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

async function defaultSpawnInherit(
  cmd: string[],
  opts: { cwd: string; env: Record<string, string | undefined> },
): Promise<SpawnInheritResult> {
  const plan = planWindowsBatchSpawn(cmd);
  const proc = Bun.spawn(plan.cmd, {
    cwd: opts.cwd,
    env: cleanEnv(opts.env),
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await proc.exited;
  return { exitCode };
}

async function defaultSpawnCapture(
  cmd: string[],
  opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs?: number },
): Promise<SpawnCaptureResult> {
  const plan = planWindowsBatchSpawn(cmd);
  const proc = Bun.spawn(plan.cmd, {
    cwd: opts.cwd,
    env: cleanEnv(opts.env),
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const timer = setTimeout(() => {
    try { proc.kill(); } catch {}
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Windows: start a command outside the caller's Job Object. herdr puts every pane in a job with
 * KILL_ON_JOB_CLOSE, and `detached` does not leave it, so a daemon started from a pane died with that pane.
 * A process created through WMI (Win32_Process.Create) is parented to the WMI service, not to us, so it
 * survives. The console is hidden (ShowWindow = 0); the command line travels in an environment variable so
 * PowerShell never re-parses it. Returns the new pid, or null when WMI is unavailable.
 */
export function startOutsideJobWindows(commandLine: string, cwd: string): number | null {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
    "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:AGY_FIXPACK_WMI_CMD; CurrentDirectory = $env:AGY_FIXPACK_WMI_CWD; ProcessStartupInformation = $si }",
    "if ($r.ReturnValue -ne 0) { exit 1 }",
    "[Console]::Out.Write($r.ProcessId)",
  ].join("; ");
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, AGY_FIXPACK_WMI_CMD: commandLine, AGY_FIXPACK_WMI_CWD: cwd },
    });
    const pid = Number.parseInt(out.trim(), 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** cmd.exe command line that runs the daemon with its output appended to daemon.log. */
export function windowsDaemonCommandLine(bunBin: string, entry: string, stateDir: string, logFile: string): string {
  const inner = [bunBin, "run", entry, "daemon", "--state-dir", stateDir].map(quoteWindowsBatchArg).join(" ");
  return `cmd.exe /d /s /c "${inner} >>${quoteWindowsBatchArg(logFile)} 2>&1"`;
}

export function defaultEnsureBackgroundDaemon(
  stateDir: string,
  pluginDir: string,
  repoRoot: string,
  env: Record<string, string | undefined>,
  probe: (pid: number) => DaemonPidVerdict = (pid) => probeDaemonPid(pid, { pluginDir }),
  windows: { platform?: NodeJS.Platform; startOutsideJob?: (commandLine: string, cwd: string) => number | null } = {},
): boolean {
  const pidFile = daemonPidFilePath(pluginDir);
  if (existsSync(pidFile)) {
    try {
      const { pid } = parseDaemonPidFile(readFileSync(pidFile, "utf8"));
      // A live pid alone is not enough: after a reboot or crash the pid may belong to another process, which
      // would otherwise block the daemon forever. Only a proven daemon suppresses the spawn; in every other case
      // the new daemon's own lock check decides whether it may run.
      if (probe(pid) === "daemon") return false;
    } catch {
      // stale pidfile; proceed to spawn
    }
  }

  const entry = join(repoRoot, "bin", "agy-fixpack.ts");
  if (!existsSync(entry)) return false;

  if ((windows.platform ?? process.platform) === "win32") {
    // The WMI-created daemon gets the user's default environment, not ours (pane identity is irrelevant to it
    // anyway). Falls back to a plain detached spawn below when WMI is unavailable.
    try {
      mkdirSync(pluginDir, { recursive: true });
      const cmdLine = windowsDaemonCommandLine(process.execPath, entry, stateDir, join(pluginDir, "daemon.log"));
      if ((windows.startOutsideJob ?? startOutsideJobWindows)(cmdLine, repoRoot) !== null) return true;
    } catch {}
  }

  let logFd: number | null = null;
  try {
    mkdirSync(pluginDir, { recursive: true });
    logFd = openSync(join(pluginDir, "daemon.log"), "a");
  } catch {
    logFd = null;
  }

  try {
    const proc = Bun.spawn([process.execPath, "run", entry, "daemon", "--state-dir", stateDir], {
      stdin: "ignore",
      stdout: logFd !== null ? logFd : "ignore",
      stderr: logFd !== null ? logFd : "ignore",
      // The daemon is a global background service: never inherit the launching pane's identity, otherwise
      // herdr attributes every daemon `hc send` (incl. `/clear`) to that pane and agy treats it as chat.
      env: daemonEnv(env),
      detached: true,
      windowsHide: true,
    } as Parameters<typeof Bun.spawn>[1]);
    proc.unref?.();
    return true;
  } catch {
    return false;
  } finally {
    if (logFd !== null) {
      try { closeSync(logFd); } catch {}
    }
  }
}

function parseHcRunAddress(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as { address?: unknown; terminal?: { address?: unknown } };
    if (typeof parsed.address === "string" && parsed.address.trim()) return parsed.address.trim();
    if (typeof parsed.terminal?.address === "string" && parsed.terminal.address.trim()) {
      return parsed.terminal.address.trim();
    }
  } catch {
    // non-JSON output
  }
  return null;
}

/** Internal first argument of `agy-fixpack agy` inside a pane the wrapper opened (see src/cli/agy-wrapper.ts). */
export const STATE_DIR_ARG = "--agy-fixpack-state-dir";

/** agy's own variable for the auto-compaction threshold (token count, `800K`, or `80%`; see `agy changelog` 1.5.15). */
export const AUTO_COMPACT_ENV = "AGY_CLI_AUTO_COMPACT_OVERRIDE";

/** The threshold agy-fixpack hands agy, or null when the compaction feature is off (agy keeps its default). */
export function compactionOverrideTokens(pluginDir: string, config: AgyFixpackConfig): number | null {
  if (!config.autoCompact) return null;
  const manifestPath = join(pluginDir, "installed-manifest.json");
  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<InstalledManifest>;
      if (parsed.selections?.moduleA?.contextCompaction400k === false) return null;
    } catch {
      // unreadable manifest: config.autoCompact decides
    }
  }
  return clampContextCap(config.contextCap);
}

/** Environment for the real agy process only: the bypass marker and, when enabled, the compaction threshold. */
export function agyProcessEnv(
  env: Record<string, string | undefined>,
  overrideTokens: number | null,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env, AGY_FIXPACK_BYPASS: "1" };
  if (overrideTokens !== null) out[AUTO_COMPACT_ENV] = String(overrideTokens);
  return out;
}

function defaultOnEndSignal(handler: () => void): () => void {
  // SIGHUP: terminal window closed (Windows maps the console close event to it); SIGTERM/SIGINT: wrapper killed.
  const signals: NodeJS.Signals[] = ["SIGHUP", "SIGTERM", "SIGINT"];
  if (process.platform === "win32") signals.push("SIGBREAK" as NodeJS.Signals);
  const wrapped = () => handler();
  for (const s of signals) {
    try { process.on(s, wrapped); } catch {}
  }
  return () => {
    for (const s of signals) {
      try { process.off(s, wrapped); } catch {}
    }
  };
}

/**
 * Executes an `agy` command through the Tier-2 wrapper (all native flags pass through unchanged):
 * - Meta/subcommands/bypass -> the real `agy` as is.
 * - Inside a herdr pane -> background daemon + the real `agy` with the compaction threshold.
 * - Plain terminal -> a new herdr pane running this wrapper (which then takes the in-pane path) + `hc attach`.
 *   Leaving the terminal in any way ends that pane: agy-fixpack never leaves agy running unattended.
 * - Headless `-p` -> the real `agy` with the compaction threshold; agy compacts natively within the run.
 */
export async function runAgyWrapper(
  argv: readonly string[],
  deps: AgyWrapperDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? env["HOME"] ?? env["USERPROFILE"] ?? homedir();
  const stateDir = deps.stateDir ?? defaultAgyFixpackStateDir(home);
  const shimDir = deps.shimDir ?? defaultShimDir(home);
  const repoRoot = deps.repoRoot ?? resolve(dirname(import.meta.path), "..", "..");

  const realAgy = deps.resolveRealAgy
    ? deps.resolveRealAgy()
    : resolveRealAgyBinary({ shimDir, home, env, platform });

  if (!realAgy) {
    console.error("[agy-fixpack] Could not locate the native `agy` executable on PATH.");
    return 127;
  }

  const spawnInherit = deps.spawnInherit ?? defaultSpawnInherit;
  const spawnCapture = deps.spawnCapture ?? defaultSpawnCapture;
  const classification = classifyAgyInvocation(argv, { env, isTTY: deps.isTTY });
  // herdr (`hc server start` may spawn the long-lived server) and the daemon must never inherit the bypass marker
  // or terminal-local settings, or every later pane would get them.
  const hostEnv = herdrHostEnv(env);

  // Path 1: Meta / subcommands / explicit bypass -> direct real `agy`
  if (classification.route === "meta-bypass") {
    const res = await spawnInherit([realAgy, ...argv], { cwd, env: { ...env, AGY_FIXPACK_BYPASS: "1" } });
    return res.exitCode;
  }

  const store = new AgyFixpackState(stateDir, { persist: true });
  const pluginDir = store.pluginDir;
  const agyEnv = agyProcessEnv(env, compactionOverrideTokens(pluginDir, store.getConfig()));
  const ensureDaemon =
    deps.ensureDaemon ??
    ((sDir: string, dEnv: Record<string, string | undefined>) =>
      defaultEnsureBackgroundDaemon(sDir, pluginDir, repoRoot, dEnv));

  // Path 2: already inside a herdr pane -> run agy right here
  if (classification.route === "in-herdr-interactive") {
    ensureDaemon(stateDir, hostEnv);
    const res = await spawnInherit([realAgy, ...argv], { cwd, env: agyEnv });
    return res.exitCode;
  }

  // Path 3: plain terminal -> a herdr pane that runs this wrapper, then attach to it
  if (classification.route === "plain-tty-interactive") {
    const hcBin = deps.resolveHc ? deps.resolveHc() : resolveHcBinary(undefined, env, platform);
    if (!hcBin) {
      const res = await spawnInherit([realAgy, ...argv], { cwd, env: agyEnv });
      return res.exitCode;
    }

    await spawnCapture([hcBin, "server", "start"], { cwd, env: hostEnv, timeoutMs: 5_000 }).catch(() => null);
    ensureDaemon(stateDir, hostEnv);

    // `hc run` starts the pane with the herdr server's environment, not ours, so the compaction threshold cannot be
    // passed through it. The pane runs this wrapper again; inside the pane it starts the real agy with that env.
    const self = deps.selfCommand ?? [process.execPath, "run", join(repoRoot, "bin", "agy-fixpack.ts"), "agy", STATE_DIR_ARG, stateDir];
    const runRes = await spawnCapture(
      [hcBin, "run", "--json", "--bg", "--no-parent", "--no-notify", "--cwd", cwd, "--", ...self, ...argv],
      { cwd, env: hostEnv, timeoutMs: 10_000 },
    ).catch(() => null);

    const address = runRes && runRes.exitCode === 0 ? parseHcRunAddress(runRes.stdout) : null;
    if (!address) {
      const res = await spawnInherit([realAgy, ...argv], { cwd, env: agyEnv });
      return res.exitCode;
    }

    const hcSync = (args: string[]) => {
      try {
        spawnSync(hcBin, args, { env: hostEnv as NodeJS.ProcessEnv, stdio: "ignore", timeout: 5_000, windowsHide: true });
      } catch {}
    };
    recordOwnedPane(pluginDir, address, process.pid);
    // Closing the terminal window or killing the wrapper ends the pane too; the daemon reaps it if we die first.
    const offSignal = (deps.onEndSignal ?? defaultOnEndSignal)(() => {
      hcSync(["kill", address]);
      hcSync(["rm", address]);
      forgetOwnedPane(pluginDir, address);
      process.exit(129);
    });

    try {
      const attachRes = await spawnInherit([hcBin, "attach", address], { cwd, env: hostEnv });
      const readInfo = async () => {
        const info = await spawnCapture([hcBin, "get", address, "--json"], { cwd, env: hostEnv, timeoutMs: 5_000 }).catch(() => null);
        try {
          return info && info.exitCode === 0 ? (JSON.parse(info.stdout) as { state?: string; exit_code?: unknown; signal?: unknown }) : null;
        } catch {
          return null;
        }
      };
      let parsed = await readInfo();
      if (parsed?.state === "live") {
        // Detached (ctrl+\) or the attach dropped: leaving the terminal means leaving agy. Resume later with `agy -c`.
        await spawnCapture([hcBin, "kill", address], { cwd, env: hostEnv, timeoutMs: 5_000 }).catch(() => null);
        for (let i = 0; i < 20 && parsed?.state === "live"; i += 1) {
          await new Promise((r) => setTimeout(r, 250));
          parsed = await readInfo();
        }
      }
      await spawnCapture([hcBin, "rm", address], { cwd, env: hostEnv, timeoutMs: 5_000 }).catch(() => null);
      if (parsed?.state === "finished" && typeof parsed.exit_code === "number") return parsed.exit_code;
      return attachRes.exitCode;
    } finally {
      offSignal();
      forgetOwnedPane(pluginDir, address);
    }
  }

  // Path 4: headless `-p` -> the real agy; it compacts natively at the threshold (no herdr, no relay)
  const res = await spawnInherit([realAgy, ...argv], { cwd, env: agyEnv });
  return res.exitCode;
}
