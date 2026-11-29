import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  clampContextCap,
  type AgyFixpackConfig,
} from "../shared/types.ts";
import { extractCompactionBundleAsync } from "./compaction/extractor.ts";
import { generatePrecomputedHandoff } from "./compaction/summarizer.ts";
import { resolveHcBinary } from "./herdr-bridge.ts";
import { defaultShimDir, resolveRealAgyBinary } from "./shim-manager.ts";
import { AgyFixpackState, defaultAgyFixpackStateDir } from "./state.ts";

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
  customSummarizeFn?: (prompt: string) => Promise<string>;
  now?: () => number;
}

/**
 * Classifies an `agy` CLI invocation into one of 4 deterministic Tier-2 routing paths:
 * 1. `meta-bypass`: bypass env, `-h`/`--help`/`-v`/`--version`, meta subcommands, or non-TTY without `-p`.
 * 2. `headless-print`: `-p`/`--print`/`--prompt` (NO `herdr` — uses PreInvocation cap-stop + 4-layer relay).
 * 3. `in-herdr-interactive`: interactive inside existing `herdr` (`HC_TERMINAL_ID`/`HERDR_PANE_ID`/`HERDR_TERMINAL_ID`) -> zero double-wrap!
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

    if (!afterDoubleDash && arg.startsWith("-")) {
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
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          headlessPrompt = next;
          i += 1;
        }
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
    } else if (hasPrintFlag && headlessPrompt === null) {
      headlessPrompt = arg;
    }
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

export function buildNextHeadlessArgs(
  originalArgv: readonly string[],
  bootstrapPrompt: string,
): string[] {
  const out: string[] = [];
  let replacedPrint = false;
  let consumedPrintValue = false;

  for (let i = 0; i < originalArgv.length; i += 1) {
    const arg = originalArgv[i]!;
    if (CONTINUE_FLAGS.has(arg)) {
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      if (CONVERSATION_FLAGS.has(flag)) continue;
      if (PRINT_FLAGS.has(flag)) {
        out.push(flag, bootstrapPrompt);
        replacedPrint = true;
        consumedPrintValue = true;
        continue;
      }
      out.push(arg);
      continue;
    }
    if (CONVERSATION_FLAGS.has(arg)) {
      if (originalArgv[i + 1] !== undefined) i += 1;
      continue;
    }
    if (PRINT_FLAGS.has(arg)) {
      out.push(arg, bootstrapPrompt);
      replacedPrint = true;
      if (originalArgv[i + 1] !== undefined && !originalArgv[i + 1]!.startsWith("-")) {
        consumedPrintValue = true;
        i += 1;
      }
      continue;
    }
    if (FLAGS_WITH_VALUE.has(arg) && originalArgv[i + 1] !== undefined) {
      out.push(arg, originalArgv[++i]!);
      continue;
    }
    // Skip trailing positional prompt when `-p` was separated from its prompt by other flags (e.g. `agy -p -c "prompt"`)
    if (replacedPrint && !consumedPrintValue && !arg.startsWith("-")) {
      consumedPrintValue = true;
      continue;
    }
    out.push(arg);
  }

  if (!replacedPrint) {
    out.push("-p", bootstrapPrompt);
  }
  return out;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string } | null)?.code === "EPERM";
  }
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
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: cleanEnv(opts.env),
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
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: cleanEnv(opts.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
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

export function defaultEnsureBackgroundDaemon(
  stateDir: string,
  pluginDir: string,
  repoRoot: string,
  env: Record<string, string | undefined>,
): boolean {
  const pidFile = join(pluginDir, "daemon.pid");
  if (existsSync(pidFile)) {
    try {
      const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      if (isPidAlive(pid)) return false;
    } catch {
      // stale pidfile; proceed to spawn
    }
  }

  const entry = join(repoRoot, "bin", "agy-fixpack.ts");
  if (!existsSync(entry)) return false;

  try {
    const proc = Bun.spawn([process.execPath, "run", entry, "daemon", "--state-dir", stateDir], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      env: cleanEnv(env),
      detached: true,
    } as Parameters<typeof Bun.spawn>[1]);
    proc.unref?.();
    return true;
  } catch {
    return false;
  }
}

function parseSentinelFile(filePath: string): {
  sessionId: string | null;
  transcriptPath: string | null;
  usedTokens: number | null;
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
    return { sessionId, transcriptPath, usedTokens };
  } catch {
    return null;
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
 * - In-`herdr` interactive -> reuses existing `herdr` (ZERO double-wrap) + background daemon + direct real `agy`.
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
  const bypassEnv: Record<string, string | undefined> = {
    ...env,
    AGY_FIXPACK_BYPASS: "1",
  };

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

  // Path 2: Already inside `herdr` -> ZERO double-wrapping!
  if (classification.route === "in-herdr-interactive") {
    ensureDaemon(stateDir, bypassEnv);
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
    await spawnCapture([hcBin, "server", "start"], { cwd, env: bypassEnv, timeoutMs: 5_000 }).catch(() => null);
    ensureDaemon(stateDir, bypassEnv);

    const runRes = await spawnCapture(
      [
        hcBin,
        "run",
        "--json",
        "--bg",
        "--rm",
        "--no-parent",
        "--no-notify",
        "--cwd",
        cwd,
        "--",
        realAgy,
        ...argv,
      ],
      { cwd, env: bypassEnv, timeoutMs: 10_000 },
    ).catch(() => null);

    const address = runRes && runRes.exitCode === 0 ? parseHcRunAddress(runRes.stdout) : null;
    if (!address) {
      // Graceful fallback if hc cannot host this terminal
      const res = await spawnInherit([realAgy, ...argv], { cwd, env: bypassEnv });
      return res.exitCode;
    }

    const attachRes = await spawnInherit([hcBin, "attach", address], { cwd, env: bypassEnv });
    return attachRes.exitCode;
  }

  // Path 4: Headless `-p` / `--print` / `--prompt` outer-loop compaction relay (NO `herdr`!)
  const maxGens = deps.maxGenerations ?? MAX_HEADLESS_GENERATIONS;
  const contextCap = clampContextCap(config.contextCap);
  const warnTokens = Math.max(50_000, contextCap - config.precomputeLead);
  const sentinelDir = join(pluginDir, "headless-sentinels");
  const handoffDir = join(pluginDir, "handoffs");
  mkdirSync(sentinelDir, { recursive: true });
  mkdirSync(handoffDir, { recursive: true });

  let logicalConversationId = classification.conversationId;
  let currentArgs = [...argv];
  if (logicalConversationId) {
    const mapped = resolveMappedConversationId(pluginDir, logicalConversationId);
    if (mapped !== logicalConversationId) {
      currentArgs = rewriteConversationArg(currentArgs, mapped);
    }
  }

  const originalObjective = classification.headlessPrompt ?? "Continue the task from the handoff.";
  let lastExitCode = 0;

  for (let gen = 1; gen <= maxGens; gen += 1) {
    const sentinelFile = join(sentinelDir, `cap-${process.pid}-${gen}-${randomBytes(4).toString("hex")}.json`);
    try { rmSync(sentinelFile, { force: true }); } catch {}

    const childEnv: Record<string, string | undefined> = {
      ...bypassEnv,
      AGY_FIXPACK_HEADLESS_CAP: String(contextCap),
      AGY_FIXPACK_HEADLESS_WARN: String(warnTokens),
      AGY_FIXPACK_HEADLESS_SENTINEL: sentinelFile,
    };

    const res = await spawnInherit([realAgy, ...currentArgs], { cwd, env: childEnv });
    lastExitCode = res.exitCode;

    const sentinel = parseSentinelFile(sentinelFile);
    try { rmSync(sentinelFile, { force: true }); } catch {}

    if (!sentinel) {
      // Normal completion (did not hit cap sentinel)
      return lastExitCode;
    }

    if (sentinel.sessionId) {
      if (!logicalConversationId) {
        logicalConversationId = sentinel.sessionId;
      } else if (logicalConversationId !== sentinel.sessionId) {
        recordConversationMapping(pluginDir, logicalConversationId, sentinel.sessionId, nowFn());
      }
    }

    if (gen >= maxGens || !sentinel.transcriptPath || !existsSync(sentinel.transcriptPath)) {
      return lastExitCode;
    }

    // Build 4-layer handoff off-thread (in-session-cached maps to sandboxed agy-cli since process exited)
    const relayConfig: AgyFixpackConfig =
      config.summarizer.backend === "in-session-cached"
        ? { ...config, summarizer: { ...config.summarizer, backend: "agy-cli" } }
        : config;

    const sessionId = sentinel.sessionId ?? `headless-gen-${gen}`;
    const handoff = await generatePrecomputedHandoff({
      sessionId,
      transcriptPath: sentinel.transcriptPath,
      generation: gen,
      cwd,
      promptDir: join(pluginDir, "prompts"),
      config: relayConfig,
      customSummarizeFn: deps.customSummarizeFn,
    });

    const bundleTokens =
      sentinel.usedTokens ??
      (await extractCompactionBundleAsync({ transcriptPath: sentinel.transcriptPath, cwd })).telemetry.usedTokens;
    const handoffFile = join(handoffDir, `headless-gen-${gen + 1}-${nowFn()}.md`);
    writeFileSync(handoffFile, handoff.fullHandoffPrompt + "\n", "utf8");

    const bootstrapPrompt = [
      `[AGY-FIXPACK HANDOFF Gen #${gen + 1}]`,
      `Previous headless generation reached ${bundleTokens.toLocaleString()} tokens (cap ${contextCap.toLocaleString()}).`,
      `Read "${handoffFile}" immediately with read_file to restore full L0-L3 working memory and continue seamlessly.`,
      `Original task: ${originalObjective.slice(0, 500)}`,
    ].join(" ");

    currentArgs = buildNextHeadlessArgs(argv, bootstrapPrompt);
  }

  return lastExitCode;
}
