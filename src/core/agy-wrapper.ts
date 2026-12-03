import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  clampContextCap,
  type AgyFixpackConfig,
  type InstalledManifest,
} from "../shared/types.ts";
import { extractCompactionBundleAsync } from "./compaction/extractor.ts";
import { assembleFourLayerHandoff } from "./compaction/handoff.ts";
import { daemonPidFilePath, parseDaemonPidFile, probeDaemonPid, type DaemonPidVerdict } from "./daemon-pid.ts";
import { resolveHcBinary } from "./herdr-bridge.ts";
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
const CONTINUE_FLAGS = new Set(["-c", "--continue"]);
const MAX_HEADLESS_GENERATIONS = 10;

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

export interface HeadlessCapSentinel {
  conversationId?: string;
  conversation_id?: string;
  sessionId?: string;
  transcriptPath?: string;
  transcript_path?: string;
  usedTokens?: number;
  used_tokens?: number;
  capTokens?: number;
  hardLimitTokens?: number;
}

export interface ConversationMapRecord {
  version: 1;
  mappings: Record<string, { latestPhysicalId: string; generations: string[]; updatedAt: string }>;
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
  maxGenerations?: number;
  resolveRealAgy?: () => string | null;
  resolveHc?: () => string | null;
  ensureDaemon?: (stateDir: string, env: Record<string, string | undefined>) => boolean;
  spawnInherit?: (cmd: string[], opts: { cwd: string; env: Record<string, string | undefined> }) => Promise<SpawnInheritResult>;
  spawnCapture?: (cmd: string[], opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs?: number }) => Promise<SpawnCaptureResult>;
  now?: () => number;
}

/**
 * Classifies an `agy` CLI invocation into one of 4 deterministic Tier-2 routing paths:
 * 1. `meta-bypass`: bypass env, `-h`/`--help`/`-v`/`--version`, meta subcommands, or non-TTY without `-p`.
 * 2. `headless-print`: `-p`/`--print`/`--prompt` (NO `herdr` — uses PreInvocation cap-stop + 4-layer relay).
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

function conversationMapPath(pluginDir: string): string {
  return join(pluginDir, "conversation-map.json");
}

export function readConversationMap(pluginDir: string): ConversationMapRecord {
  const file = conversationMapPath(pluginDir);
  if (!existsSync(file)) return { version: 1, mappings: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ConversationMapRecord>;
    if (parsed && typeof parsed.mappings === "object" && parsed.mappings !== null) {
      return { version: 1, mappings: parsed.mappings };
    }
  } catch {
    // ignore corrupt map
  }
  return { version: 1, mappings: {} };
}

export function resolveMappedConversationId(pluginDir: string, id: string): string {
  const map = readConversationMap(pluginDir);
  let current = id;
  const visited = new Set<string>();
  while (!visited.has(current)) {
    visited.add(current);
    const entry = map.mappings[current];
    if (!entry || !entry.latestPhysicalId || entry.latestPhysicalId === current) break;
    current = entry.latestPhysicalId;
  }
  return current;
}

export function recordConversationMapping(
  pluginDir: string,
  logicalId: string,
  nextPhysicalId: string,
  nowMs: number = Date.now(),
): void {
  if (!logicalId || !nextPhysicalId) return;
  const map = readConversationMap(pluginDir);
  const existing = map.mappings[logicalId];
  const gens = existing ? [...existing.generations] : [logicalId];
  if (!gens.includes(nextPhysicalId)) gens.push(nextPhysicalId);
  const iso = new Date(nowMs).toISOString();
  map.mappings[logicalId] = {
    latestPhysicalId: nextPhysicalId,
    generations: gens.slice(-20),
    updatedAt: iso,
  };
  // Also point every intermediate physical ID to the latest generation for seamless --resume
  for (const prevId of gens) {
    if (prevId !== nextPhysicalId && prevId !== logicalId) {
      map.mappings[prevId] = {
        latestPhysicalId: nextPhysicalId,
        generations: gens.slice(-20),
        updatedAt: iso,
      };
    }
  }
  const file = conversationMapPath(pluginDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n", "utf8");
    renameSync(tmp, file);
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
  }
}

export function rewriteConversationArg(argv: readonly string[], mappedId: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0 && CONVERSATION_FLAGS.has(arg.slice(0, eqIdx))) {
      out.push(`${arg.slice(0, eqIdx)}=${mappedId}`);
      continue;
    }
    if (CONVERSATION_FLAGS.has(arg) && argv[i + 1] !== undefined) {
      out.push(arg, mappedId);
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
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

export function buildNextHeadlessArgs(
  originalArgv: readonly string[],
  bootstrapPrompt: string,
): string[] {
  const out: string[] = [];
  const loc = locateHeadlessPrompt(originalArgv);
  let afterDoubleDash = false;

  for (let i = 0; i < originalArgv.length; i += 1) {
    const arg = originalArgv[i]!;
    // The previous prompt is replaced by the bootstrap prompt, wherever it stood.
    if (i === loc.promptIndex) continue;
    if (i === loc.printIndex) {
      const eqIdx = arg.indexOf("=");
      out.push(eqIdx > 0 ? arg.slice(0, eqIdx) : arg, bootstrapPrompt);
      continue;
    }
    if (afterDoubleDash || !isFlagShaped(arg)) {
      out.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      out.push(arg);
      continue;
    }
    if (CONTINUE_FLAGS.has(arg)) continue;
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      // Duplicate print flags or a stale conversation pointer must not leak into the next generation.
      if (CONVERSATION_FLAGS.has(flag) || PRINT_FLAGS.has(flag)) continue;
      out.push(arg);
      continue;
    }
    if (CONVERSATION_FLAGS.has(arg)) {
      if (originalArgv[i + 1] !== undefined) i += 1;
      continue;
    }
    if (PRINT_FLAGS.has(arg)) {
      const next = originalArgv[i + 1];
      if (next !== undefined && !isFlagShaped(next) && i + 1 !== loc.promptIndex) i += 1;
      continue;
    }
    if (FLAGS_WITH_VALUE.has(arg) && originalArgv[i + 1] !== undefined) {
      out.push(arg, originalArgv[++i]!);
      continue;
    }
    out.push(arg);
  }

  if (loc.printIndex < 0) {
    out.push("-p", bootstrapPrompt);
  }
  return out;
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

function isHeadlessCompactionEnabled(pluginDir: string, config: AgyFixpackConfig): boolean {
  if (!config.autoCompact) return false;
  const manifestPath = join(pluginDir, "installed-manifest.json");
  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<InstalledManifest>;
      if (typeof parsed.selections?.moduleA?.contextCompaction400k === "boolean") {
        return parsed.selections.moduleA.contextCompaction400k;
      }
    } catch {
      // fall back to config.autoCompact
    }
  }
  return true;
}

function parseObservedSessionFile(filePath: string): {
  sessionId: string | null;
  transcriptPath: string | null;
} | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const sessionId =
      (typeof raw["sessionId"] === "string" && raw["sessionId"].trim()) ||
      (typeof raw["conversationId"] === "string" && raw["conversationId"].trim()) ||
      (typeof raw["conversation_id"] === "string" && raw["conversation_id"].trim()) ||
      null;
    const transcriptPath =
      (typeof raw["transcriptPath"] === "string" && raw["transcriptPath"].trim()) ||
      (typeof raw["transcript_path"] === "string" && raw["transcript_path"].trim()) ||
      null;
    return sessionId ? { sessionId, transcriptPath } : null;
  } catch {
    return null;
  }
}

function parseSummaryRequestFile(filePath: string): {
  sessionId: string | null;
  transcriptPath: string;
  usedTokens: number | null;
  summaryFile: string | null;
} | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (!raw || typeof raw.transcriptPath !== "string") return null;
    return {
      sessionId: typeof raw.conversationId === "string" ? raw.conversationId : null,
      transcriptPath: raw.transcriptPath,
      usedTokens: typeof raw.usedTokens === "number" ? raw.usedTokens : null,
      summaryFile: typeof raw.summaryFile === "string" ? raw.summaryFile : null,
    };
  } catch {
    return null;
  }
}

function parseSentinelFile(filePath: string): {
  sessionId: string | null;
  transcriptPath: string | null;
  usedTokens: number | null;
  summaryFile?: string | null;
} | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as HeadlessCapSentinel;
    const sessionId =
      (typeof raw.conversationId === "string" && raw.conversationId.trim()) ||
      (typeof raw.conversation_id === "string" && raw.conversation_id.trim()) ||
      (typeof raw.sessionId === "string" && raw.sessionId.trim()) ||
      null;
    const transcriptPath =
      (typeof raw.transcriptPath === "string" && raw.transcriptPath.trim()) ||
      (typeof raw.transcript_path === "string" && raw.transcript_path.trim()) ||
      null;
    const usedTokens =
      typeof raw.usedTokens === "number" && Number.isFinite(raw.usedTokens)
        ? raw.usedTokens
        : typeof raw.used_tokens === "number" && Number.isFinite(raw.used_tokens)
          ? raw.used_tokens
          : null;
    const summaryFile = typeof (raw as { summaryFile?: unknown }).summaryFile === "string" ? ((raw as { summaryFile?: string }).summaryFile as string) : null;
    return { sessionId, transcriptPath, usedTokens, summaryFile };
  } catch {
    return null;
  }
}

const HANDOFF_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Headless handoff files are read once by the next generation; drop the ones left by old relay runs. */
function pruneStaleHandoffs(handoffDir: string, nowMs: number): void {
  let names: string[];
  try {
    names = readdirSync(handoffDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!/^headless-gen-\d+-.+\.md$/.test(name)) continue;
    const file = join(handoffDir, name);
    try {
      if (nowMs - statSync(file).mtimeMs > HANDOFF_RETENTION_MS) rmSync(file, { force: true });
    } catch {}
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

/**
 * Executes an `agy` command through the 100% CLI-compatible Tier-2 wrapper:
 * - Meta/subcommands/bypass -> direct real `agy`.
 * - In-`herdr` interactive -> runs agy in the current herdr pane + background daemon + direct real `agy`.
 * - Plain-TTY interactive -> `hc server start` + background daemon + `hc run` + `hc attach` (graceful fallback if no `hc`).
 * - Headless `-p` -> NO `herdr`; outer-loop `PreInvocation` cap-stop sentinel + 4-layer compaction + `--conversation` ID map.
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
  const nowFn = deps.now ?? Date.now;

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
  // Only the real agy we start directly gets the bypass marker. herdr (`hc server start` may spawn the long-lived
  // server, `hc run` may auto-start it) and the daemon must never inherit it, or every later pane would run with
  // AGY_FIXPACK_BYPASS=1 and skip the daemon and the headless relay.
  const bypassEnv: Record<string, string | undefined> = {
    ...env,
    AGY_FIXPACK_BYPASS: "1",
  };
  const hostEnv = herdrHostEnv(env);

  // Path 1: Meta / subcommands / explicit bypass -> direct real `agy`
  if (classification.route === "meta-bypass") {
    const res = await spawnInherit([realAgy, ...argv], { cwd, env: bypassEnv });
    return res.exitCode;
  }

  const store = new AgyFixpackState(stateDir, { persist: true });
  const config = store.getConfig();
  const pluginDir = store.pluginDir;
  const ensureDaemon =
    deps.ensureDaemon ??
    ((sDir: string, dEnv: Record<string, string | undefined>) =>
      defaultEnsureBackgroundDaemon(sDir, pluginDir, repoRoot, dEnv));

  // Path 2: already inside a herdr pane -> run agy right here
  if (classification.route === "in-herdr-interactive") {
    ensureDaemon(stateDir, hostEnv);
    const res = await spawnInherit([realAgy, ...argv], { cwd, env: bypassEnv });
    return res.exitCode;
  }

  // Path 3: Plain terminal TTY -> transparent `hc run --bg` + `hc attach` (fallback to direct `agy` if no `hc`)
  if (classification.route === "plain-tty-interactive") {
    const hcBin = deps.resolveHc ? deps.resolveHc() : resolveHcBinary(undefined, env, platform);
    if (!hcBin) {
      const res = await spawnInherit([realAgy, ...argv], { cwd, env: bypassEnv });
      return res.exitCode;
    }

    // Best-effort ensure hc server is running
    await spawnCapture([hcBin, "server", "start"], { cwd, env: hostEnv, timeoutMs: 5_000 }).catch(() => null);
    ensureDaemon(stateDir, hostEnv);

    const runRes = await spawnCapture(
      [
        hcBin,
        "run",
        "--json",
        "--bg",
        "--no-parent",
        "--no-notify",
        "--cwd",
        cwd,
        "--",
        realAgy,
        ...argv,
      ],
      { cwd, env: hostEnv, timeoutMs: 10_000 },
    ).catch(() => null);

    const address = runRes && runRes.exitCode === 0 ? parseHcRunAddress(runRes.stdout) : null;
    if (!address) {
      // Graceful fallback if hc cannot host this terminal
      const res = await spawnInherit([realAgy, ...argv], { cwd, env: bypassEnv });
      return res.exitCode;
    }

    const attachRes = await spawnInherit([hcBin, "attach", address], { cwd, env: hostEnv });
    // Propagate agy's own exit code. A detached-but-live terminal keeps running and returns 0.
    const info = await spawnCapture([hcBin, "get", address, "--json"], { cwd, env: hostEnv, timeoutMs: 5_000 }).catch(() => null);
    try {
      const parsed = info && info.exitCode === 0 ? JSON.parse(info.stdout) : null;
      if (parsed && parsed.state === "finished") {
        await spawnCapture([hcBin, "rm", address], { cwd, env: hostEnv, timeoutMs: 5_000 }).catch(() => null);
        if (typeof parsed.exit_code === "number") return parsed.exit_code;
        return parsed.signal ? 128 : attachRes.exitCode;
      }
      if (parsed && parsed.state === "live") return 0;
    } catch {}
    return attachRes.exitCode;
  }

  // Path 4: Headless `-p` / `--print` / `--prompt` outer-loop compaction relay (NO `herdr`!)
  let logicalConversationId = classification.conversationId;
  let currentArgs = [...argv];
  if (logicalConversationId) {
    const mapped = resolveMappedConversationId(pluginDir, logicalConversationId);
    if (mapped !== logicalConversationId) {
      currentArgs = rewriteConversationArg(currentArgs, mapped);
    }
  }

  // If compaction is disabled, run real `agy` directly WITHOUT setting headless cap-stop sentinel env vars
  if (!isHeadlessCompactionEnabled(pluginDir, config)) {
    const cleanChildEnv: Record<string, string | undefined> = { ...bypassEnv };
    delete cleanChildEnv["AGY_FIXPACK_HEADLESS_CAP"];
    delete cleanChildEnv["AGY_FIXPACK_HEADLESS_WARN"]; // legacy, no longer used
    delete cleanChildEnv["AGY_FIXPACK_HEADLESS_SENTINEL"];
    delete cleanChildEnv["AGY_FIXPACK_SESSION_FILE"];
    const res = await spawnInherit([realAgy, ...currentArgs], { cwd, env: cleanChildEnv });
    return res.exitCode;
  }

  const maxGens = deps.maxGenerations ?? MAX_HEADLESS_GENERATIONS;
  const contextCap = clampContextCap(config.contextCap);
  const sentinelDir = join(pluginDir, "headless-sentinels");
  const handoffDir = join(pluginDir, "handoffs");
  mkdirSync(sentinelDir, { recursive: true });
  mkdirSync(handoffDir, { recursive: true });

  const originalObjective = classification.headlessPrompt ?? "Continue the task from the handoff.";
  pruneStaleHandoffs(handoffDir, Date.now());
  let lastExitCode = 0;

  for (let gen = 1; gen <= maxGens; gen += 1) {
    const nonce = `${process.pid}-${gen}-${randomBytes(4).toString("hex")}`;
    const sentinelFile = join(sentinelDir, `cap-${nonce}.json`);
    const sessionFile = join(sentinelDir, `session-${nonce}.json`);
    try { rmSync(sentinelFile, { force: true }); } catch {}
    try { rmSync(sessionFile, { force: true }); } catch {}

    const childEnv: Record<string, string | undefined> = {
      ...bypassEnv,
      AGY_FIXPACK_HEADLESS_CAP: String(contextCap),
      AGY_FIXPACK_HEADLESS_SENTINEL: sentinelFile,
      AGY_FIXPACK_SESSION_FILE: sessionFile,
    };
    delete childEnv["AGY_FIXPACK_HEADLESS_WARN"];
    const requestFile = `${sentinelFile}.summary-request.json`;
    try { rmSync(requestFile, { force: true }); } catch {}

    const res = await spawnInherit([realAgy, ...currentArgs], { cwd, env: childEnv });
    lastExitCode = res.exitCode;

    let sentinel = parseSentinelFile(sentinelFile);
    const observedSession = parseObservedSessionFile(sessionFile);
    const request = parseSummaryRequestFile(requestFile);
    try { rmSync(sentinelFile, { force: true }); } catch {}
    try { rmSync(sessionFile, { force: true }); } catch {}
    try { rmSync(requestFile, { force: true }); } catch {}
    // The model may answer the summary request with SUMMARY_WRITTEN and end its turn before any further
    // PreInvocation fires: a written summary file still means "relay", never "task finished".
    const inSessionSummaryFile = sentinel?.summaryFile ?? (request?.summaryFile && existsSync(request.summaryFile) ? request.summaryFile : null);
    let inSessionSummary: string | null = null;
    if (inSessionSummaryFile) {
      try {
        const text = readFileSync(inSessionSummaryFile, "utf8").trim();
        if (text.length >= 80) inSessionSummary = text;
      } catch {}
      try { rmSync(inSessionSummaryFile, { force: true }); } catch {}
    }
    if (inSessionSummary && !sentinel && request) {
      sentinel = { sessionId: request.sessionId, transcriptPath: request.transcriptPath, usedTokens: request.usedTokens, summaryFile: inSessionSummaryFile };
    }

    const activeSessionId = sentinel?.sessionId ?? observedSession?.sessionId ?? null;
    if (activeSessionId) {
      if (!logicalConversationId) {
        logicalConversationId = activeSessionId;
      } else if (logicalConversationId !== activeSessionId) {
        recordConversationMapping(pluginDir, logicalConversationId, activeSessionId, nowFn());
      }
    }

    if (!sentinel || !inSessionSummary) {
      // Either the run finished below the cap, or the session never wrote its summary (it ignored the bounded
      // requests, or the run ended first). There is nothing to relay: agy's own compaction handled the context
      // and its exit code is the result.
      if (request && !inSessionSummary) {
        console.error("[agy-fixpack] The context cap was reached but the session did not write its handoff summary; agy's own compaction handled the context (no relay).");
      }
      return lastExitCode;
    }

    if (gen >= maxGens || !sentinel.transcriptPath || !existsSync(sentinel.transcriptPath)) {
      return lastExitCode;
    }

    const bundle = await extractCompactionBundleAsync({
      transcriptPath: sentinel.transcriptPath,
      cwd,
      rawUserTailTokens: config.rawUserTailTokens,
    });
    // The session summarized itself while its prompt cache was warm; L0/L2/L3 come from the extractor.
    const fullHandoffPrompt = assembleFourLayerHandoff({ generation: gen, summaryText: inSessionSummary, bundle });

    const bundleTokens = sentinel.usedTokens ?? bundle.telemetry.usedTokens;
    // Unique per relay run (pid + random nonce) so concurrent headless relays never share a handoff file.
    const handoffFile = join(handoffDir, `headless-gen-${gen + 1}-${nonce}.md`);
    writeFileSync(
      handoffFile,
      [fullHandoffPrompt, "", "# Original Task (verbatim)", "", originalObjective].join("\n") + "\n",
      "utf8",
    );

    const bootstrapPrompt = [
      `[AGY-FIXPACK HANDOFF Gen #${gen + 1}]`,
      `The previous generation reached ${bundleTokens.toLocaleString()} tokens (cap ${contextCap.toLocaleString()}) and was compacted.`,
      `First read "${handoffFile}" with read_file: it holds the full working memory and, at the end, the original task verbatim.`,
      `Then continue the task from where it stopped.`,
    ].join(" ");

    currentArgs = buildNextHeadlessArgs(argv, bootstrapPrompt);
  }

  return lastExitCode;
}
