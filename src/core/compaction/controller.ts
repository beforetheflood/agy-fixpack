import { type AgyFixpackConfig, type HerdrPane } from "../../shared/types.ts";
import { createHerdrBridge, hasPendingPromptDraft, type HerdrBridge } from "../herdr-bridge.ts";
import { getAgyFixpackState, type AgyFixpackState } from "../state.ts";
import { parseAgyTranscriptSteps, readBoundedTail, readTranscriptTelemetry } from "./extractor.ts";

// Compaction is agy's own. At the configured cap agy compacts by itself (the wrapper hands it
// AGY_CLI_AUTO_COMPACT_OVERRIDE); the daemon only sends a native `/compact` for Idle-to-Compact. Both keep the
// conversation ID, the screen history and the prompt cache, and both write a `CHECKPOINT` step to the transcript.
// After any CHECKPOINT the PreInvocation hook (agy-compact-restore.mjs) adds the hard state agy's summary lacks.

export interface CompactionDeps {
  store?: AgyFixpackState;
  bridge?: HerdrBridge;
  sendCommand?: (paneId: string, command: string) => Promise<void>;
  readScreen?: (paneId: string) => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface CompactionActionResult {
  ok: boolean;
  paneId: string;
  message: string;
}

/** How long a native `/compact` may take before the attempt counts as failed (agy shows its own progress). */
export const NATIVE_COMPACT_TIMEOUT_MS = 180_000;

export function isPaneIdleReady(pane: HerdrPane): boolean {
  const status = pane.agent_status;
  if (status !== "idle" && status !== "done") return false;
  if ((pane as { launch_pending?: boolean }).launch_pending === true) return false;
  return true;
}

/** step_index of the newest CHECKPOINT in the transcript tail, or null when there is none. */
export function lastCheckpointStepIndex(transcriptPath: string): number | null {
  try {
    const { text } = readBoundedTail(transcriptPath, 4 * 1024 * 1024);
    let last: number | null = null;
    for (const st of parseAgyTranscriptSteps(text)) {
      if (st.type === "CHECKPOINT") last = st.stepIndex;
    }
    return last;
  } catch {
    return null;
  }
}

/**
 * Sends a native `/compact` to an idle agy pane and waits until the transcript shows a new CHECKPOINT.
 * Never types into a pane with an unsent draft or a running turn.
 */
export function executeCompactionForPane(
  pane: HerdrPane,
  options: { manual?: boolean; deps?: CompactionDeps } = {},
): Promise<CompactionActionResult> {
  const store = options.deps?.store ?? getAgyFixpackState();
  return store.trackCompaction(runNativeCompact(pane, { ...options, deps: { ...options.deps, store } }));
}

async function runNativeCompact(
  pane: HerdrPane,
  options: { manual?: boolean; deps?: CompactionDeps },
): Promise<CompactionActionResult> {
  const deps = options.deps ?? {};
  const store = deps.store ?? getAgyFixpackState();
  const config: AgyFixpackConfig = store.getConfig();
  const nowFn = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const fail = (message: string): CompactionActionResult => ({ ok: false, paneId: pane.pane_id, message });

  if (pane.agent !== "agy") return fail("Refused: compaction only runs in agy panes.");
  if (!isPaneIdleReady(pane)) return fail(`Refused: pane is not idle (status: ${pane.agent_status ?? "unknown"}).`);

  const rt = store.ensurePane(pane.pane_id);
  if (rt.compacting) return fail("Compaction already in progress for this pane.");
  const now = nowFn();
  if (!options.manual && rt.lastCompactFailureAtMs != null && now - rt.lastCompactFailureAtMs < config.compactCooldownMs) {
    return fail(`Backing off after a failed compaction attempt${rt.lastError ? ` (${rt.lastError})` : ""}.`);
  }
  if (!rt.transcriptPath) return fail("Refused: no agy transcript is bound to this pane yet.");

  let bridge: HerdrBridge | null = deps.bridge ?? null;
  const ensureBridge = (): HerdrBridge => (bridge ??= createHerdrBridge({ mode: "hc-cli" }));
  const sendCommand = deps.sendCommand ?? ((id: string, cmd: string) => ensureBridge().sendCommand(id, cmd));
  const readScreen =
    deps.readScreen ??
    (deps.sendCommand ? deps.bridge?.readScreen?.bind(deps.bridge) : (id: string) => ensureBridge().readScreen?.(id) ?? Promise.resolve(null));

  if (readScreen && hasPendingPromptDraft(await readScreen(pane.pane_id).catch(() => null))) {
    return fail("Deferred: the input box holds an unsent draft.");
  }

  rt.compacting = true;
  rt.lastError = null;
  const transcriptPath = rt.transcriptPath;
  const before = lastCheckpointStepIndex(transcriptPath);
  let result: CompactionActionResult;
  try {
    await sendCommand(pane.pane_id, "/compact");
    const deadline = nowFn() + NATIVE_COMPACT_TIMEOUT_MS;
    let after = before;
    while (nowFn() < deadline) {
      await sleep(1_000);
      after = lastCheckpointStepIndex(transcriptPath);
      if (after !== null && (before === null || after > before)) break;
    }
    if (after !== null && (before === null || after > before)) {
      rt.lastCompactedAtMs = nowFn();
      rt.lastCompactFailureAtMs = null;
      result = { ok: true, paneId: pane.pane_id, message: `Native /compact finished (CHECKPOINT at step ${after}).` };
    } else {
      rt.lastError = `Native /compact sent, but no CHECKPOINT appeared within ${NATIVE_COMPACT_TIMEOUT_MS / 1000}s; retried after the cooldown.`;
      rt.lastCompactFailureAtMs = nowFn();
      result = fail(rt.lastError);
    }
  } catch (error) {
    rt.lastError = `Native /compact could not be sent: ${error instanceof Error ? error.message : String(error)}`;
    rt.lastCompactFailureAtMs = nowFn();
    result = fail(rt.lastError);
  } finally {
    rt.compacting = false;
    store.markDirty();
    store.save();
  }
  return result;
}

/** Refreshes each bound agy pane's token telemetry from its transcript (keepalive and the status line use it). */
export function tickAgyTelemetry(panes: readonly HerdrPane[], deps: { store?: AgyFixpackState } = {}): void {
  const store = deps.store ?? getAgyFixpackState();
  for (const pane of panes) {
    if (pane.agent !== "agy") continue;
    const rt = store.getPane(pane.pane_id);
    if (!rt?.transcriptPath) continue;
    const telemetry = readTranscriptTelemetry(rt.transcriptPath);
    if (telemetry) store.updateTelemetry(pane.pane_id, telemetry);
  }
}
