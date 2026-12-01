import { buildInSessionSummaryInstruction } from "../../shared/summary-instruction.mjs";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  COMPACT_SUMMARIZE_MARKER_PREFIX,
  type AgyFixpackConfig,
  type AgyStore,
  type HerdrPane,
  type PrecomputedHandoff,
  type SummarizerBackend,
} from "../../shared/types.ts";
import { resolveAgyStoreFromHook } from "../agy-binding.ts";
import { createHerdrBridge, hasPendingPromptDraft, type HerdrBridge } from "../herdr-bridge.ts";
import { getAgyFixpackState, type AgyFixpackState } from "../state.ts";
import { extractCompactionBundleAsync, parseAgyTranscriptSteps, readBoundedTail, readTranscriptTelemetry } from "./extractor.ts";
import { assembleFourLayerHandoff, generatePrecomputedHandoff } from "./summarizer.ts";

export interface CompactionDeps {
  store?: AgyFixpackState;
  bridge?: HerdrBridge;
  sendLine?: (paneId: string, line: string) => Promise<void>;
  sendCommand?: (paneId: string, command: string) => Promise<void>;
  readScreen?: (paneId: string) => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  resolveStore?: (pane: HerdrPane) => Promise<AgyStore | null>;
  resolveSession?: (pane: HerdrPane) => Promise<string | null>;
  getPaneStatus?: (paneId: string) => Promise<HerdrPane["agent_status"] | null>;
  customSummarizeFn?: (prompt: string) => Promise<string>;
}

export interface CompactionActionResult {
  ok: boolean;
  paneId: string;
  strategy: AgyFixpackConfig["strategy"];
  summarizerUsed: SummarizerBackend | "fallback" | null;
  usedPrecomputed: boolean;
  tokensBefore: number | null;
  handoffFile: string | null;
  message: string;
}

const MAX_PRECOMPUTE_AGE_MS = 5 * 60 * 1000;
const MAX_HANDOFF_FILES_PER_PANE = 20;
/** After a failed precompute (summarizer error / fallback placeholder) wait this long before asking again. */
const PRECOMPUTE_RETRY_BACKOFF_MS = 2 * 60 * 1000;

/**
 * How far the live token count may drift from a precomputed summary before it is considered stale. Scaled to the
 * configured window: the precompute fires `precomputeLead` tokens before the cap, so the drift has to cover that
 * lead plus a margin, but a fixed 80k would never invalidate anything on small windows.
 */
export function precomputeTokenDrift(config: Pick<AgyFixpackConfig, "contextCap" | "precomputeLead">): number {
  return Math.min(80_000, config.precomputeLead + Math.floor(config.contextCap * 0.1));
}

const SUBAGENT_HEAD_RE = /parent_conversation_id|parentConversationId|subagent_reminder|You are a subagent|invoked as a subagent/i;
const USER_INPUT_RE = /"type"\s*:\s*"USER_INPUT"/;

function readHead(path: string, maxBytes: number): string | null {
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(Math.min(maxBytes, st.size));
      const n = readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * True when a conversation directory looks like the empty session `/clear` just opened: no transcript yet, or a
 * transcript without any user turn. Subagent conversations and sessions that already received a prompt (e.g. a
 * headless summarizer or another pane) are never mistaken for it.
 */
export function isUnusedConversation(transcriptPath: string): boolean {
  const dir = dirname(transcriptPath);
  const candidates = [transcriptPath, join(dir, "transcript.jsonl")];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const head = readHead(file, 64 * 1024);
    if (head === null) return false;
    if (SUBAGENT_HEAD_RE.test(head) || USER_INPUT_RE.test(head)) return false;
  }
  return true;
}

function isIdleStatus(status: HerdrPane["agent_status"] | null | undefined): boolean {
  return status === "idle" || status === "done" || status === null || status === undefined;
}

/** Genuine user messages after `afterStepIndex` (synthetic agy-fixpack markers and summary acks excluded). */
export function readUserMessagesAfter(transcriptPath: string, afterStepIndex: number | null | undefined): string[] {
  try {
    const { text } = readBoundedTail(transcriptPath, 512 * 1024);
    const steps = parseAgyTranscriptSteps(text);
    const out: string[] = [];
    for (const st of steps) {
      if (typeof afterStepIndex === "number" && st.stepIndex <= afterStepIndex) continue;
      if (!/USER_INPUT|user_input/i.test(st.type)) continue;
      const body = String(st.content || "")
        .replace(/<\/?USER_REQUEST>/g, "")
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
        .trim();
      if (!body || /^\[AGY_(?:FIXPACK|NEXT)_[A-Z_]+:/.test(body)) continue;
      out.push(body.replace(/\s+/g, " ").slice(0, 2000));
    }
    return out;
  } catch {
    return [];
  }
}

function brainRootOf(transcriptPath: string): string {
  // <brain>/<id>/.system_generated/logs/transcript*.jsonl
  return dirname(dirname(dirname(dirname(transcriptPath))));
}

export function listConversationDirs(transcriptPath: string): Set<string> {
  try {
    return new Set(readdirSync(brainRootOf(transcriptPath)));
  } catch {
    return new Set();
  }
}

/** Conversation dirs that did not exist before /clear (compared by name, so fs timestamp granularity is irrelevant). */
export function findNewConversationDirs(
  oldTranscriptPath: string,
  before: Set<string>,
  excludeId: string | null,
  excludeIds: ReadonlySet<string> = new Set(),
): Array<{ id: string; transcriptPath: string; createdMs: number }> {
  const out: Array<{ id: string; transcriptPath: string; createdMs: number }> = [];
  // Only the real layout <brain>/<id>/.system_generated/logs/transcript*.jsonl has a brain dir to search;
  // anything else would make us scan an unrelated parent directory.
  const logsDir = dirname(oldTranscriptPath);
  if (basename(logsDir) !== "logs" || basename(dirname(logsDir)) !== ".system_generated") return out;
  const brainRoot = brainRootOf(oldTranscriptPath);
  for (const name of listConversationDirs(oldTranscriptPath)) {
    if (before.has(name) || name === excludeId || excludeIds.has(name) || !/^[A-Za-z0-9-]{8,}$/.test(name)) continue;
    try {
      const st = statSync(join(brainRoot, name));
      if (!st.isDirectory()) continue;
      out.push({ id: name, transcriptPath: join(brainRoot, name, ".system_generated", "logs", "transcript_full.jsonl"), createdMs: st.mtimeMs });
    } catch {}
  }
  return out.sort((x, y) => y.createdMs - x.createdMs);
}

export function isPaneIdleReady(pane: HerdrPane): boolean {
  const status = pane.agent_status;
  if (status !== "idle" && status !== "done") return false;
  if ((pane as { launch_pending?: boolean }).launch_pending === true) return false;
  return true;
}

function resolveDefaultBridge(deps: CompactionDeps): HerdrBridge {
  return deps.bridge ?? createHerdrBridge({ mode: "hc-cli" });
}

function pruneOldHandoffs(handoffDir: string, safePane: string, nowMs: number): void {
  try {
    const entries = readdirSync(handoffDir);
    const genPrefix = `${safePane}-gen-`;
    const genFiles = entries
      .filter((f) => f.startsWith(genPrefix) && f.endsWith(".md"))
      .sort();
    if (genFiles.length > MAX_HANDOFF_FILES_PER_PANE) {
      for (const stale of genFiles.slice(0, genFiles.length - MAX_HANDOFF_FILES_PER_PANE)) {
        rmSync(join(handoffDir, stale), { force: true });
      }
    }
    const inSessionPrefix = `${safePane}-insession-`;
    const inSessionFiles = entries
      .filter((f) => f.startsWith(inSessionPrefix) && f.endsWith(".md"))
      .sort();
    for (const stale of inSessionFiles) {
      const fullPath = join(handoffDir, stale);
      try {
        const ageMs = nowMs - statSync(fullPath).mtimeMs;
        if (ageMs > 5 * 60 * 1000) {
          rmSync(fullPath, { force: true });
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // Non-fatal cleanup
  }
}

export async function requestInSessionCachedSummary(params: {
  paneId: string;
  summaryFile: string;
  timeoutMs: number;
  sendLine: (paneId: string, line: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}): Promise<string | null> {
  const { paneId, summaryFile, timeoutMs, sendLine, sleep, now } = params;
  const tag = now().toString(36);
  const instruction = buildInSessionSummaryInstruction({
    mode: "interactive",
    markerPrefix: COMPACT_SUMMARIZE_MARKER_PREFIX,
    tag,
    summaryFile,
  });

  try {
    await sendLine(paneId, instruction);
  } catch {
    return null;
  }

  const deadline = now() + Math.min(timeoutMs, 60_000);
  let lastSize = -1;
  let stableReads = 0;

  while (now() < deadline) {
    await sleep(400);
    if (!existsSync(summaryFile)) continue;
    try {
      const size = statSync(summaryFile).size;
      if (size >= 80 && size === lastSize) {
        stableReads += 1;
        if (stableReads >= 1) {
          const text = readFileSync(summaryFile, "utf8").trim();
          if (text.length >= 80) return text;
        }
      } else {
        lastSize = size;
        stableReads = 0;
      }
    } catch {
      // retry
    }
  }

  if (existsSync(summaryFile)) {
    try {
      const text = readFileSync(summaryFile, "utf8").trim();
      if (text.length >= 80) return text;
    } catch {}
  }
  return null;
}

export async function triggerPrecomputeForPane(
  pane: HerdrPane,
  deps: CompactionDeps = {},
): Promise<PrecomputedHandoff | null> {
  if (pane.agent !== "agy") return null;

  const store = deps.store ?? getAgyFixpackState();
  const rt = store.getPane(pane.pane_id);
  if (!rt?.transcriptPath || !rt.sessionId) return null;

  const existingPromise = store.inFlightPrecomputes.get(pane.pane_id);
  if (existingPromise) return existingPromise;

  const targetSessionId = rt.sessionId;
  const targetTranscriptPath = rt.transcriptPath;
  const targetGeneration = rt.generation;

  rt.precompute = {
    phase: "precomputing",
    readyAt: rt.precompute.readyAt,
    computedAtTokens: rt.precompute.computedAtTokens,
    error: null,
  };

  const work = (async (): Promise<PrecomputedHandoff | null> => {
    try {
      const config = store.getConfig();
      const precomputeConfig: AgyFixpackConfig =
        config.summarizer.backend === "in-session-cached"
          ? { ...config, summarizer: { ...config.summarizer, backend: "agy-cli" } }
          : config;

      const handoff = await generatePrecomputedHandoff({
        sessionId: targetSessionId,
        transcriptPath: targetTranscriptPath,
        generation: targetGeneration,
        cwd: rt.cwd ?? pane.foreground_cwd ?? pane.cwd,
        promptDir: join(store.pluginDir, "prompts"),
        config: precomputeConfig,
        customSummarizeFn: deps.customSummarizeFn,
      });

      const latestRt = store.getPane(pane.pane_id);
      if (!latestRt || latestRt.sessionId !== targetSessionId || latestRt.transcriptPath !== targetTranscriptPath) {
        return null;
      }
      // setPrecomputed refuses to cache a fallback placeholder (phase "error" + retry backoff instead).
      store.setPrecomputed(pane.pane_id, handoff);
      if (handoff.usedFallback) {
        latestRt.precompute.failedAtMs = (deps.now ?? Date.now)();
        latestRt.lastError = `Summarizer unavailable, compaction postponed: ${handoff.fallbackError ?? "fallback placeholder"}`;
        store.markDirty();
        return null;
      }
      return handoff;
    } catch (error) {
      const latestRt = store.getPane(pane.pane_id);
      if (latestRt && latestRt.sessionId === targetSessionId) {
        latestRt.precompute = {
          phase: "error",
          readyAt: null,
          computedAtTokens: null,
          error: error instanceof Error ? error.message : String(error),
          failedAtMs: (deps.now ?? Date.now)(),
        };
      }
      return null;
    } finally {
      store.inFlightPrecomputes.delete(pane.pane_id);
    }
  })();

  store.inFlightPrecomputes.set(pane.pane_id, work);
  return work;
}

export function executeCompactionForPane(
  pane: HerdrPane,
  options: { manual?: boolean; deps?: CompactionDeps } = {},
): Promise<CompactionActionResult> {
  const store = options.deps?.store ?? getAgyFixpackState();
  // Tracked so daemon shutdown and `--once` never exit between `/clear` and the bootstrap injection.
  return store.trackCompaction(runCompactionForPane(pane, { ...options, deps: { ...options.deps, store } }));
}

async function runCompactionForPane(
  pane: HerdrPane,
  options: { manual?: boolean; deps?: CompactionDeps } = {},
): Promise<CompactionActionResult> {
  const deps = options.deps ?? {};
  const store = deps.store ?? getAgyFixpackState();
  const config = store.getConfig();

  if (pane.agent !== "agy") {
    return {
      ok: false,
      paneId: pane.pane_id,
      strategy: config.strategy,
      summarizerUsed: null,
      usedPrecomputed: false,
      tokensBefore: null,
      handoffFile: null,
      message: "Refused: compaction is strictly restricted to agy panes.",
    };
  }

  const rt = store.ensurePane(pane.pane_id);
  const nowFn = deps.now ?? Date.now;
  const now = nowFn();

  if (!isPaneIdleReady(pane)) {
    return {
      ok: false,
      paneId: pane.pane_id,
      strategy: config.strategy,
      summarizerUsed: null,
      usedPrecomputed: false,
      tokensBefore: rt.telemetry?.usedTokens ?? null,
      handoffFile: null,
      message: `Refused compaction: pane is not idle (status: ${pane.agent_status ?? "unknown"}).`,
    };
  }

  if (rt.compacting) {
    return {
      ok: false,
      paneId: pane.pane_id,
      strategy: config.strategy,
      summarizerUsed: null,
      usedPrecomputed: false,
      tokensBefore: rt.telemetry?.usedTokens ?? null,
      handoffFile: null,
      message: "Compaction already in progress for this pane.",
    };
  }

  if (!options.manual && rt.lastCompactedAtMs !== null && now - rt.lastCompactedAtMs < config.compactCooldownMs) {
    return {
      ok: false,
      paneId: pane.pane_id,
      strategy: config.strategy,
      summarizerUsed: null,
      usedPrecomputed: false,
      tokensBefore: rt.telemetry?.usedTokens ?? null,
      handoffFile: null,
      message: "Cooldown active after previous compaction.",
    };
  }

  if (!options.manual && rt.lastCompactFailureAtMs != null && now - rt.lastCompactFailureAtMs < config.compactCooldownMs) {
    return {
      ok: false,
      paneId: pane.pane_id,
      strategy: config.strategy,
      summarizerUsed: null,
      usedPrecomputed: false,
      tokensBefore: rt.telemetry?.usedTokens ?? null,
      handoffFile: null,
      message: `Backing off after a failed compaction attempt${rt.lastError ? ` (${rt.lastError})` : ""}.`,
    };
  }

  rt.compacting = true;
  rt.lastError = null;
  let cachedBridge: HerdrBridge | null = deps.bridge ?? null;
  const ensureBridge = (): HerdrBridge => {
    cachedBridge ??= resolveDefaultBridge(deps);
    return cachedBridge;
  };
  const sendLine = deps.sendLine ?? ((paneId, line) => ensureBridge().sendPrompt(paneId, line));
  const sendCommand = deps.sendCommand ?? deps.sendLine ?? ((paneId, cmd) => ensureBridge().sendCommand(paneId, cmd));
  const screenReader =
    deps.readScreen ??
    (deps.sendLine || deps.sendCommand
      ? deps.bridge?.readScreen?.bind(deps.bridge)
      : (paneId: string) => ensureBridge().readScreen?.(paneId) ?? Promise.resolve(null));
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const getPaneStatus =
    deps.getPaneStatus ??
    (deps.sendLine || deps.sendCommand
      ? undefined
      : async (paneId: string): Promise<HerdrPane["agent_status"] | null> => {
          try {
            const panes = await ensureBridge().listPanes();
            return panes.find((p) => p.pane_id === paneId)?.agent_status ?? null;
          } catch {
            return null;
          }
        });

  let handoffFile: string | null = null;
  let clearDispatched = false;
  let workStarted = false;
  let result: CompactionActionResult | null = null;

  try {
    result = await (async (): Promise<CompactionActionResult> => {
      const tokensBefore = rt.telemetry?.usedTokens ?? null;

      // Draft protection: never inject /compact, summary prompt, or /clear when user has unsent text in the input box
      if (screenReader) {
        const screen = await screenReader(pane.pane_id).catch(() => null);
        if (hasPendingPromptDraft(screen)) {
          return {
            ok: false,
            paneId: pane.pane_id,
            strategy: config.strategy,
            summarizerUsed: null,
            usedPrecomputed: false,
            tokensBefore,
            handoffFile: null,
            message: "Deferred compaction: pane input box contains an unsent user draft.",
          };
        }
      }

      if (config.strategy === "native-compact") {
        await sendCommand(pane.pane_id, "/compact");
        rt.lastCompactedAtMs = nowFn();
        store.markDirty();
        store.save();
        return {
          ok: true,
          paneId: pane.pane_id,
          strategy: "native-compact",
          summarizerUsed: null,
          usedPrecomputed: false,
          tokensBefore,
          handoffFile: null,
          message: "Sent native /compact command to agy PTY.",
        };
      }

      if (!rt.transcriptPath || !rt.sessionId || !existsSync(rt.transcriptPath)) {
        return {
          ok: false,
          paneId: pane.pane_id,
          strategy: "clear-splice",
          summarizerUsed: null,
          usedPrecomputed: false,
          tokensBefore,
          handoffFile: null,
          message: "Refused /clear: no active agy transcript is bound yet to build a lossless handoff.",
        };
      }

      const oldSessionId = rt.sessionId;
      const oldTranscriptPath = rt.transcriptPath;
      const handoffDir = join(store.pluginDir, "handoffs");
      mkdirSync(handoffDir, { recursive: true });
      const safePane = pane.pane_id.replace(/[^a-zA-Z0-9._-]/g, "_");
      const paneCwd = rt.cwd ?? pane.foreground_cwd ?? pane.cwd;

      const tryReusePrecomputed = async (
        fallbackBackendLabel: SummarizerBackend,
        preExtractedBundle?: Awaited<ReturnType<typeof extractCompactionBundleAsync>>,
      ): Promise<{ handoff: PrecomputedHandoff; summarizerUsed: CompactionActionResult["summarizerUsed"] } | null> => {
        const pendingPre = store.inFlightPrecomputes.get(pane.pane_id);
        if (pendingPre) {
          await pendingPre.catch(() => null);
        }
        const cached = store.getPrecomputed(pane.pane_id);
        const currentTokens = tokensBefore ?? 0;
        const checkNow = nowFn();
        const isValidPrecomputed =
          cached !== null &&
          cached.sessionId === oldSessionId &&
          cached.transcriptPath === oldTranscriptPath &&
          cached.usedFallback !== true &&
          checkNow - cached.computedAt <= MAX_PRECOMPUTE_AGE_MS &&
          Math.abs(currentTokens - cached.computedAtTokens) <= precomputeTokenDrift(config);
        if (!isValidPrecomputed || !cached) return null;

        const freshBundle = preExtractedBundle ?? await extractCompactionBundleAsync({
          transcriptPath: oldTranscriptPath,
          cwd: paneCwd,
          rawUserTailTokens: config.rawUserTailTokens,
        });
        return {
          handoff: {
            ...cached,
            l0HardState: freshBundle.l0.markdown,
            l2TailMarkdown: freshBundle.l2RawUserTail,
            l3Pointer: freshBundle.l3Pointer,
            lastStepIndex: freshBundle.lastStepIndex,
            fullHandoffPrompt: assembleFourLayerHandoff({
              generation: rt.generation,
              summaryText: cached.summaryText,
              bundle: freshBundle,
            }),
          },
          summarizerUsed: cached.usedFallback ? "fallback" : fallbackBackendLabel,
        };
      };

      workStarted = true;
      let handoff: PrecomputedHandoff | null = null;
      let usedPrecomputed = false;
      let summarizerUsed: CompactionActionResult["summarizerUsed"] = null;

      if (config.summarizer.backend === "in-session-cached") {
        const prePromptBundle = await extractCompactionBundleAsync({
          transcriptPath: oldTranscriptPath,
          cwd: paneCwd,
          rawUserTailTokens: config.rawUserTailTokens,
        });

        // Write the temporary in-session summary INSIDE the active workspace when available so agy's
        // native out-of-workspace write confirmation never blocks unattended compaction, then delete immediately.
        const useWorkspaceTmp = Boolean(paneCwd && existsSync(paneCwd));
        const tempSummaryFile = useWorkspaceTmp
          ? join(paneCwd!, `.agy-fixpack-summary-${now}.tmp.md`)
          : join(handoffDir, `${safePane}-insession-${now}.md`);
        let inSessionSummary: string | null = null;
        try {
          inSessionSummary = await requestInSessionCachedSummary({
            paneId: pane.pane_id,
            summaryFile: tempSummaryFile,
            timeoutMs: config.summarizer.timeoutMs,
            sendLine,
            sleep,
            now: nowFn,
          });
        } finally {
          try { rmSync(tempSummaryFile, { force: true }); } catch {}
        }

        if (getPaneStatus) {
          const settleDeadline = nowFn() + 6_000;
          let liveStatus = await getPaneStatus(pane.pane_id);
          while (liveStatus && liveStatus !== "idle" && liveStatus !== "done" && nowFn() < settleDeadline) {
            await sleep(400);
            liveStatus = await getPaneStatus(pane.pane_id);
          }
          if (liveStatus && liveStatus !== "idle" && liveStatus !== "done") {
            return {
              ok: false,
              paneId: pane.pane_id,
              strategy: "clear-splice",
              summarizerUsed: null,
              usedPrecomputed: false,
              tokensBefore,
              handoffFile: null,
              message: `Aborted /clear: pane remained ${liveStatus} after Scheme-1 summary request (refusing to inject /clear into an active or blocked turn).`,
            };
          }
        }

        if (inSessionSummary) {
          handoff = {
            sessionId: oldSessionId,
            transcriptPath: oldTranscriptPath,
            computedAt: nowFn(),
            computedAtTokens: prePromptBundle.telemetry.usedTokens,
            lastStepIndex: prePromptBundle.lastStepIndex,
            summaryText: inSessionSummary,
            l0HardState: prePromptBundle.l0.markdown,
            l2TailMarkdown: prePromptBundle.l2RawUserTail,
            l3Pointer: prePromptBundle.l3Pointer,
            fullHandoffPrompt: assembleFourLayerHandoff({
              generation: rt.generation,
              summaryText: inSessionSummary,
              bundle: prePromptBundle,
            }),
            usedFallback: false,
          };
          summarizerUsed = "in-session-cached";
        } else {
          const reused = await tryReusePrecomputed("agy-cli", prePromptBundle);
          if (reused) {
            handoff = reused.handoff;
            summarizerUsed = reused.summarizerUsed;
            usedPrecomputed = true;
          } else {
            const fallbackConfig: AgyFixpackConfig = {
              ...config,
              summarizer: { ...config.summarizer, backend: "agy-cli" },
            };
            handoff = await generatePrecomputedHandoff({
              sessionId: oldSessionId,
              transcriptPath: oldTranscriptPath,
              generation: rt.generation,
              cwd: paneCwd,
              promptDir: join(store.pluginDir, "prompts"),
              config: fallbackConfig,
              customSummarizeFn: deps.customSummarizeFn,
            });
            summarizerUsed = handoff.usedFallback ? "fallback" : "agy-cli";
          }
        }
      } else {
        const reused = await tryReusePrecomputed(config.summarizer.backend);
        if (reused) {
          handoff = reused.handoff;
          summarizerUsed = reused.summarizerUsed;
          usedPrecomputed = true;
        } else {
          handoff = await generatePrecomputedHandoff({
            sessionId: oldSessionId,
            transcriptPath: oldTranscriptPath,
            generation: rt.generation,
            cwd: paneCwd,
            promptDir: join(store.pluginDir, "prompts"),
            config,
            customSummarizeFn: deps.customSummarizeFn,
          });
          summarizerUsed = handoff.usedFallback ? "fallback" : config.summarizer.backend;
        }
      }

      if (handoff.usedFallback) {
        // The summarizer was unreachable and only a deterministic placeholder exists: wiping the user's context
        // with /clear now would lose the working memory. Keep the session and retry after the backoff.
        rt.lastError = `Refused /clear: summarizer unavailable, only a fallback placeholder summary exists (${handoff.fallbackError ?? "unknown error"}).`;
        store.markDirty();
        return {
          ok: false,
          paneId: pane.pane_id,
          strategy: "clear-splice",
          summarizerUsed: "fallback",
          usedPrecomputed,
          tokensBefore,
          handoffFile: null,
          message: rt.lastError,
        };
      }

      const dispatchNow = nowFn();
      handoffFile = join(handoffDir, `${safePane}-gen-${rt.generation + 1}-${dispatchNow}.md`);
      writeFileSync(handoffFile, handoff.fullHandoffPrompt + "\n", "utf8");
      pruneOldHandoffs(handoffDir, safePane, dispatchNow);

      store.attachSegmentSummary(pane.pane_id, oldSessionId, handoff.summaryText, tokensBefore);

      // Re-check input box right before `/clear` in case the user started typing during summary generation
      if (screenReader) {
        const preClearScreen = await screenReader(pane.pane_id).catch(() => null);
        if (hasPendingPromptDraft(preClearScreen)) {
          return {
            ok: false,
            paneId: pane.pane_id,
            strategy: "clear-splice",
            summarizerUsed,
            usedPrecomputed,
            tokensBefore,
            handoffFile,
            message: `Deferred /clear: user began typing a draft during summary generation (handoff saved at ${handoffFile}).`,
          };
        }
      }

      // a message the user sent after the summary snapshot runs in the OLD generation; never wipe it with
      // /clear while that turn is running, and copy every late user message into the handoff so nothing is lost.
      if (getPaneStatus) {
        const liveNow = await getPaneStatus(pane.pane_id).catch(() => null);
        if (liveNow === "working" || liveNow === "blocked") {
          return {
            ok: false,
            paneId: pane.pane_id,
            strategy: "clear-splice",
            summarizerUsed,
            usedPrecomputed,
            tokensBefore,
            handoffFile,
            message: `Deferred /clear: the pane is ${liveNow} (a user turn arrived during compaction); will retry on a later tick.`,
          };
        }
      }
      if (oldTranscriptPath) {
        const late = readUserMessagesAfter(oldTranscriptPath, handoff.lastStepIndex);
        if (late.length > 0) {
          try {
            appendFileSync(
              handoffFile,
              ["", "## Messages received during compaction (verbatim, newest last)", "", ...late.map((m) => `- ${m}`), ""].join("\n"),
              "utf8",
            );
          } catch {}
        }
      }

      // Step 1: Send `/clear` to rotate agy's underlying conversationId cleanly
      const nextGeneration = rt.generation + 1;
      const dirsBeforeClear = oldTranscriptPath ? listConversationDirs(oldTranscriptPath) : new Set<string>();
      await sendCommand(pane.pane_id, "/clear");
      clearDispatched = true;
      // The pre-/clear session is closed for good: a stale binding or a restart must never re-attach it.
      store.markSessionCompacted(pane.pane_id, oldSessionId);
      rt.lastCompactedAtMs = nowFn();
      rt.telemetry = null;
      store.setPrecomputed(pane.pane_id, null);
      store.markDirty();
      store.save();

      const resolveSess =
        deps.resolveSession ??
        (async (p: HerdrPane): Promise<string | null> => {
          const resolved = deps.resolveStore
            ? await deps.resolveStore(p).catch(() => null)
            : resolveAgyStoreFromHook(p, { stateDir: store.stateDir });
          if (resolved && resolved.session !== oldSessionId) {
            store.observePaneSession(p.pane_id, resolved.session, resolved.path, rt.cwd ?? p.foreground_cwd ?? p.cwd);
          }
          return resolved?.session ?? null;
        });
      let rotatedSessionId: string | null = null;
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await sleep(500);
        const latestSess = await resolveSess(pane).catch(() => null);
        if (latestSess && latestSess !== oldSessionId) {
          rotatedSessionId = latestSess;
          break;
        }
      }

      if (!rotatedSessionId && oldTranscriptPath) {
        // Real agy creates the new conversation directory on /clear but only fires SessionStart with the first
        // prompt of the new session, so the binding cannot confirm the rotation yet. Accept a brain
        // directory created after /clear as the new session; the bootstrap line below is its first prompt and
        // the SessionStart binding then confirms it on the next tick.
        // All panes, subagents and headless summarizers share the brain dir: ignore sessions other panes own, and
        // accept a candidate only when exactly one unused conversation appeared (anything else is ambiguous, and
        // injecting the handoff into the wrong session is worse than leaving the pane unbound).
        const fresh = findNewConversationDirs(
          oldTranscriptPath,
          dirsBeforeClear,
          oldSessionId,
          store.sessionIdsClaimedByOtherPanes(pane.pane_id),
        ).filter((c) => isUnusedConversation(c.transcriptPath));
        if (fresh.length === 1 && (!getPaneStatus || isIdleStatus(await getPaneStatus(pane.pane_id)))) {
          const newest = fresh[0]!;
          store.observePaneSession(pane.pane_id, newest.id, newest.transcriptPath, rt.cwd ?? pane.foreground_cwd ?? pane.cwd);
          rotatedSessionId = newest.id;
        }
      }

      if (!rotatedSessionId) {
        // Detach the stale pre-/clear transcript so future ticks NEVER re-read the old capped
        // transcript and repeatedly /clear the user's fresh session in a cooldown loop.
        rt.sessionId = null;
        rt.transcriptPath = null;
        rt.lastError = `/clear was sent, but session did not rotate away from ${oldSessionId} within confirmation window. Handoff preserved at ${handoffFile}.`;
        store.markDirty();
        store.save();
        return {
          ok: false,
          paneId: pane.pane_id,
          strategy: "clear-splice",
          summarizerUsed,
          usedPrecomputed,
          tokensBefore,
          handoffFile,
          message: rt.lastError,
        };
      }

      // Step 2: Inject compact single-line bootstrap instruction ONLY after confirming new session takeover
      const bootstrapLine = `[AGY-FIXPACK HANDOFF Gen #${nextGeneration}] Context was compacted at ${tokensBefore?.toLocaleString() ?? "cap"} tokens. Read "${handoffFile}" immediately with read_file to restore full L0-L3 working memory and continue seamlessly.`;
      await sendLine(pane.pane_id, bootstrapLine);

      return {
        ok: true,
        paneId: pane.pane_id,
        strategy: "clear-splice",
        summarizerUsed,
        usedPrecomputed,
        tokensBefore,
        handoffFile,
        message: `Rotated agy session via /clear (${oldSessionId} -> ${rotatedSessionId}; ${summarizerUsed}${usedPrecomputed ? ", precomputed" : ""}).`,
      };
    })();
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    rt.lastError = clearDispatched && handoffFile
      ? `/clear succeeded, but bootstrap injection failed (${message}). Manually read ${handoffFile}`
      : message;
    return {
      ok: false,
      paneId: pane.pane_id,
      strategy: config.strategy,
      summarizerUsed: null,
      usedPrecomputed: false,
      tokensBefore: rt.telemetry?.usedTokens ?? null,
      handoffFile,
      message: rt.lastError,
    };
  } finally {
    rt.compacting = false;
    if (result?.ok) {
      rt.lastCompactFailureAtMs = null;
    } else if (workStarted || result === null) {
      rt.lastCompactFailureAtMs = nowFn();
    }
  }
}

export async function tickAgyCompactionMonitor(
  panes: readonly HerdrPane[],
  deps: CompactionDeps = {},
): Promise<void> {
  const store = deps.store ?? getAgyFixpackState();
  const config = store.getConfig();
  const now = (deps.now ?? Date.now)();
  const precomputeThreshold = Math.max(20_000, config.contextCap - config.precomputeLead);

  for (const pane of panes) {
    if (pane.agent !== "agy") continue;
    const rt = store.getPane(pane.pane_id);
    if (!rt?.transcriptPath || !rt.sessionId) continue;

    const telemetry = readTranscriptTelemetry(rt.transcriptPath);
    if (!telemetry) continue;
    store.updateTelemetry(pane.pane_id, telemetry);

    if (config.summarizer.backend !== "in-session-cached") {
      const existingPrecompute = store.getPrecomputed(pane.pane_id);
      const hasFreshPrecompute =
        existingPrecompute !== null &&
        existingPrecompute.sessionId === rt.sessionId &&
        now - existingPrecompute.computedAt < MAX_PRECOMPUTE_AGE_MS &&
        Math.abs(telemetry.usedTokens - existingPrecompute.computedAtTokens) < precomputeTokenDrift(config);
      const failedRecently =
        rt.precompute.phase === "error" &&
        rt.precompute.failedAtMs != null &&
        now - rt.precompute.failedAtMs < PRECOMPUTE_RETRY_BACKOFF_MS;

      if (
        telemetry.usedTokens >= precomputeThreshold &&
        !hasFreshPrecompute &&
        !failedRecently &&
        !store.inFlightPrecomputes.has(pane.pane_id) &&
        !rt.compacting
      ) {
        void triggerPrecomputeForPane(pane, deps);
      }
    }

    if (config.autoCompact && isPaneIdleReady(pane) && telemetry.usedTokens >= config.contextCap && !rt.compacting) {
      void executeCompactionForPane(pane, { manual: false, deps });
    }
  }
}
