import {
  KEEPALIVE_CLAUDE_DEFAULT_SEC,
  KEEPALIVE_DOWNGRADE_SEC,
  KEEPALIVE_GEMINI4_DEFAULT_SEC,
  KEEPALIVE_GEMINI4_TAIL_COST_TOKENS,
  KEEPALIVE_MARKER_PREFIX,
  type AgyFixpackConfig,
  type AgyFixpackPaneRuntime,
  type HerdrPane,
  type KeepaliveModelFamily,
} from "../shared/types.ts";
import { isPaneIdleReady } from "./compaction/controller.ts";
import { createHerdrBridge, hasModelTurnSpinner, hasPendingPromptDraft, type HerdrBridge } from "./herdr-bridge.ts";
import { getAgyFixpackState, type AgyFixpackState } from "./state.ts";

export interface KeepaliveDeps {
  store?: AgyFixpackState;
  bridge?: HerdrBridge;
  sendPing?: (paneId: string, text: string) => Promise<void>;
  readScreen?: (paneId: string) => Promise<string | null>;
  now?: () => number;
  random?: () => number;
  /** Idle-to-Compact hook; the daemon wires this to executeCompactionForPane. */
  idleCompact?: (pane: HerdrPane) => Promise<unknown>;
  /** Daemon poll interval; a ping due longer ago than this allows means the daemon was asleep or stopped. */
  tickIntervalMs?: number;
}

/** A turn without a model reply for this long is reported as `KA paused(busy)`. */
const BUSY_REPORT_AFTER_MS = 120_000;
/**
 * herdr reports `working` for as long as agy has a background task or subagent running, even after the model ended
 * its turn and only waits (agy moves any command that runs longer than ~10 s to a background task). The prompt cache
 * expires by the time of the last model request, not by herdr's status, so a `working` pane whose last request is
 * this old and that shows no model-turn spinner is treated as waiting: a ping then reaches the model at once
 * (measured: answered within a second, the background task kept running).
 */
const WAITING_AFTER_REQUEST_MS = 30_000;

/** Grace window during which a `working` status is attributed to our own keepalive heartbeat reply. */
const PING_ACK_GRACE_MS = 45_000;
/** Minimum cache survival ratio to count a keepalive ping as a cache hit. */
const PING_HIT_THRESHOLD = 0.5;
/** Default daemon poll interval (see `agy-fixpack daemon --interval-ms`). */
const DEFAULT_TICK_INTERVAL_MS = 15_000;
/** Minimum lateness tolerated before a due ping is assumed to hit an already expired cache. */
const MIN_LATE_PING_TOLERANCE_MS = 30_000;

// Claude is tested first: a gateway id like "neon/claude-sonnet-4" carries a Gemini codename as its provider prefix.
const GEMINI4_MODEL_RE = /gemini[-_\s]?4(?:$|[^0-9])|(?:^|[\s_\-/])(?:hydrogen|helium|lithium|neon|argon)(?:$|[\s_()\-/])/i;
const CLAUDE_MODEL_RE = /claude|sonnet|opus|haiku/i;

export function classifyKeepaliveModelFamily(model: string | null | undefined): KeepaliveModelFamily {
  if (!model || !model.trim()) return "unknown";
  const normalized = model.trim();
  if (CLAUDE_MODEL_RE.test(normalized)) return "claude";
  if (GEMINI4_MODEL_RE.test(normalized)) return "gemini-4";
  return "unsupported";
}

/** How late a due ping may run before the prompt cache is presumed cold (sleep/wake, daemon restart). */
export function latePingToleranceMs(tickIntervalMs: number | undefined): number {
  const tick = typeof tickIntervalMs === "number" && Number.isFinite(tickIntervalMs) && tickIntervalMs > 0 ? tickIntervalMs : DEFAULT_TICK_INTERVAL_MS;
  return Math.max(MIN_LATE_PING_TOLERANCE_MS, 2 * tick);
}

export function estimateKeepalivePingCostTokens(
  usedTokens: number,
  modelFamily: KeepaliveModelFamily,
): number | null {
  if (!Number.isFinite(usedTokens) || usedTokens <= 0) return null;
  if (modelFamily === "unsupported") return null;
  if (modelFamily === "claude") return Math.round(usedTokens * 0.1);
  return Math.round(usedTokens * 0.05 + KEEPALIVE_GEMINI4_TAIL_COST_TOKENS);
}

function pickIntervalSec(intervalsSec: readonly number[], pingIndex: number): number {
  if (intervalsSec.length === 0) return KEEPALIVE_GEMINI4_DEFAULT_SEC;
  return intervalsSec[Math.min(Math.max(0, pingIndex), intervalsSec.length - 1)]!;
}

export function resolveKeepaliveIntervalSec(
  config: AgyFixpackConfig,
  modelFamily: KeepaliveModelFamily,
  downgradedTo120s: boolean,
  pingIndex = 0,
): number | null {
  if (modelFamily === "unsupported") return null;
  if (downgradedTo120s) return KEEPALIVE_DOWNGRADE_SEC;
  const configured = config.keepalive.intervalsSec;
  const isModelAwareDefault =
    configured.length === 0 || (configured.length === 1 && configured[0] === KEEPALIVE_GEMINI4_DEFAULT_SEC);
  if (isModelAwareDefault) {
    return modelFamily === "claude" ? KEEPALIVE_CLAUDE_DEFAULT_SEC : KEEPALIVE_GEMINI4_DEFAULT_SEC;
  }
  return pickIntervalSec(configured, pingIndex);
}

/**
 * Never downgrades model or reasoning effort on ping (doing so busts prefix cache 100%).
 */
export function buildKeepalivePingText(tagId: string): string {
  // Kept to one short line: agy shows the ping and its reply like any other turn, and there is no hidden input channel.
  return `${KEEPALIVE_MARKER_PREFIX}${tagId}] Reply exactly: OK`;
}

export function isKeepaliveEnabledForPane(config: AgyFixpackConfig, enabledOverride: boolean | null): boolean {
  return enabledOverride !== null ? enabledOverride : config.keepalive.enabled;
}

export function computeNextPingAt(
  baseMs: number,
  intervalsSec: readonly number[] | number,
  pingIndex: number,
  jitterSec: number,
  random: () => number = Math.random,
): number {
  const interval = typeof intervalsSec === "number" ? intervalsSec : pickIntervalSec(intervalsSec, pingIndex);
  const jitter = jitterSec > 0 ? Math.round((random() * 2 - 1) * jitterSec) : 0;
  return baseMs + Math.max(30, interval + jitter) * 1000;
}

function resetKeepaliveIdleStretch(rt: AgyFixpackPaneRuntime): void {
  rt.keepalive.idleSinceMs = null;
  rt.keepalive.pingsInCurrentIdle = 0;
  // A ping from an earlier stretch must not count toward this one (Idle-to-Compact waits one interval after the
  // last ping *of this stretch*).
  rt.keepalive.lastPingAtMs = null;
  rt.keepalive.nextPingAtMs = null;
  rt.keepalive.pendingPingAtMs = null;
  rt.keepalive.currentIntervalSec = null;
  rt.keepalive.downgradedTo120s = false;
  rt.keepalive.abortedByCold120s = false;
  rt.keepalive.lastPingStepIndex = null;
  rt.keepalive.prevPromptTokensBeforePing = null;
  rt.keepalive.idleCompactRequestedAtMs = null;
}

export async function warmPaneOnce(
  pane: HerdrPane,
  deps: KeepaliveDeps = {},
  opts: { waiting?: boolean } = {},
): Promise<{ ok: boolean; tag: string | null; reason?: string }> {
  if (pane.agent !== "agy") {
    return { ok: false, tag: null, reason: "Refused: keepalive is strictly restricted to agy panes." };
  }
  if (!opts.waiting && !isPaneIdleReady(pane)) {
    return { ok: false, tag: null, reason: `Pane is currently ${pane.agent_status ?? "unknown"}; skipping keep-warm ping.` };
  }

  const store = deps.store ?? getAgyFixpackState();
  const rt = store.ensurePane(pane.pane_id);
  if (rt.compacting) {
    return { ok: false, tag: null, reason: "Compaction in progress; skipping keep-warm ping." };
  }

  const modelFamily = classifyKeepaliveModelFamily(rt.telemetry?.model);
  if (modelFamily === "unsupported") {
    return {
      ok: false,
      tag: null,
      reason: `Refused: keepalive only supports Gemini 4 and Claude sessions (model: ${rt.telemetry?.model ?? "unknown"}).`,
    };
  }

  const now = (deps.now ?? Date.now)();
  const tag = `${now.toString(36)}-${rt.keepalive.totalPings + 1}`;
  const text = buildKeepalivePingText(tag);
  let resolvedBridge: HerdrBridge | null = deps.bridge ?? null;
  const ensureBridge = (): HerdrBridge => {
    resolvedBridge ??= createHerdrBridge({ mode: "hc-cli" });
    return resolvedBridge;
  };

  // Draft protection: read the visible terminal screen before injecting a keepalive ping so we
  // NEVER concatenate onto or submit an unsent user draft sitting in the input box.
  const screenReader =
    deps.readScreen ??
    (deps.sendPing
      ? deps.bridge?.readScreen?.bind(deps.bridge)
      : (paneId: string) => ensureBridge().readScreen?.(paneId) ?? Promise.resolve(null));
  if (screenReader) {
    const screen = await screenReader(pane.pane_id).catch(() => null);
    if (hasPendingPromptDraft(screen)) {
      return {
        ok: false,
        tag: null,
        reason: "Pane input box contains an unsent user draft; skipping keep-warm ping.",
      };
    }
  }

  const sendPing =
    deps.sendPing ??
    (async (paneId: string, promptText: string): Promise<void> => {
      await ensureBridge().sendPrompt(paneId, promptText);
    });

  const prePingStepIndex = rt.telemetry?.lastStepIndex ?? null;
  const prePingPromptTokens = rt.telemetry && rt.telemetry.usedTokens > 0 ? rt.telemetry.usedTokens : null;

  await sendPing(pane.pane_id, text);
  rt.keepalive.lastPingAtMs = now;
  rt.keepalive.pendingPingAtMs = now;
  rt.keepalive.lastPingTag = tag;
  rt.keepalive.lastPingStepIndex = prePingStepIndex;
  rt.keepalive.prevPromptTokensBeforePing = prePingPromptTokens;
  rt.keepalive.pingsInCurrentIdle += 1;
  rt.keepalive.totalPings += 1;
  store.markDirty();
  store.save();
  return { ok: true, tag };
}

/**
 * Idle-to-Compact (optional, `keepalive.compactOnMaxPings`): the user stayed away through the whole keepalive
 * stretch plus one more interval, or keepalive gave up on a cold cache after at least one ping (then at once).
 */
/** Below this size a native /compact saves too little to be worth a model call. */
const IDLE_COMPACT_MIN_TOKENS = 20_000;

async function maybeIdleCompact(
  pane: HerdrPane,
  rt: AgyFixpackPaneRuntime,
  config: AgyFixpackConfig,
  modelFamily: KeepaliveModelFamily,
  usedTokens: number,
  now: number,
  store: AgyFixpackState,
  deps: KeepaliveDeps,
  opts: { cacheCold?: boolean } = {},
): Promise<void> {
  const lastInterval = (rt.keepalive.currentIntervalSec ?? resolveKeepaliveIntervalSec(config, modelFamily, rt.keepalive.downgradedTo120s, 0) ?? 0) * 1000;
  const cooldownOk = rt.lastCompactedAtMs === null || now - rt.lastCompactedAtMs >= config.compactCooldownMs;
  if (
    !config.keepalive.compactOnMaxPings ||
    !deps.idleCompact ||
    rt.compacting ||
    !cooldownOk ||
    (rt.keepalive.idleCompactRequestedAtMs ?? null) !== null ||
    usedTokens <= IDLE_COMPACT_MIN_TOKENS ||
    rt.keepalive.lastPingAtMs === null ||
    // A warm cache is worth one more interval for the user to come back to; a cold one is not: waiting only risks
    // the user returning to a full cold read.
    (!opts.cacheCold && (lastInterval <= 0 || now - rt.keepalive.lastPingAtMs < lastInterval))
  ) {
    return;
  }
  rt.keepalive.idleCompactRequestedAtMs = now;
  store.markDirty();
  let result: unknown = null;
  try {
    result = await deps.idleCompact(pane);
  } catch {
    // compaction failures are reported by the controller; never break the keepalive loop
  }
  // A deferred or refused attempt (unsent draft, pane busy, summary not written) must not lock Idle-to-Compact for the
  // rest of the stretch; the controller's own failure backoff keeps retries from spending tokens every tick.
  if (result && typeof result === "object" && (result as { ok?: unknown }).ok === false) {
    rt.keepalive.idleCompactRequestedAtMs = null;
  }
}

/** Reads the pane's screen; an unreadable screen counts as a running model turn (no ping). */
async function paneShowsModelTurn(pane: HerdrPane, deps: KeepaliveDeps): Promise<boolean> {
  const reader =
    deps.readScreen ??
    (deps.bridge?.readScreen
      ? deps.bridge.readScreen.bind(deps.bridge)
      : deps.sendPing
        ? undefined
        : (paneId: string) => createHerdrBridge({ mode: "hc-cli" }).readScreen?.(paneId) ?? Promise.resolve(null));
  if (!reader) return true;
  const screen = await reader(pane.pane_id).catch(() => null);
  if (screen === null) return true;
  return hasModelTurnSpinner(screen);
}

export async function tickAgyKeepaliveMonitor(
  panes: readonly HerdrPane[],
  deps: KeepaliveDeps = {},
): Promise<string[]> {
  const store = deps.store ?? getAgyFixpackState();
  const config = store.getConfig();
  const now = (deps.now ?? Date.now)();
  const random = deps.random ?? Math.random;
  const warmedPanes: string[] = [];

  for (const pane of panes) {
    if (pane.agent !== "agy") continue;
    const rt = store.ensurePane(pane.pane_id);
    const enabled = isKeepaliveEnabledForPane(config, rt.keepalive.enabledOverride);

    if (rt.compacting || pane.agent_status === "blocked") {
      resetKeepaliveIdleStretch(rt);
      continue;
    }

    let waiting = false;
    if (pane.agent_status === "working") {
      const withinSelfPingWindow =
        rt.keepalive.pendingPingAtMs !== null && now - rt.keepalive.pendingPingAtMs < PING_ACK_GRACE_MS;
      if (withinSelfPingWindow) {
        continue;
      }
      const lastRequest = rt.telemetry?.lastPlannerCreatedAtMs ?? null;
      const quiet = lastRequest !== null && now - lastRequest >= WAITING_AFTER_REQUEST_MS;
      if (quiet && !(await paneShowsModelTurn(pane, deps))) {
        waiting = true;
      } else {
        resetKeepaliveIdleStretch(rt);
        // The model is being called or a foreground step runs: a message typed now waits for that step and then
        // joins the task, so no ping. Report a pause that lasts unusually long instead of failing silently.
        rt.keepalive.inactiveReason = !enabled ? "disabled" : lastRequest !== null && now - lastRequest > BUSY_REPORT_AFTER_MS ? "busy" : null;
        store.markDirty();
        continue;
      }
    }

    if (!waiting && !isPaneIdleReady(pane)) {
      rt.keepalive.nextPingAtMs = null;
      continue;
    }

    const telemetry = rt.telemetry;

    // Keep attributing a later `working` to our own ping until its turn shows up in the transcript (or the grace
    // window ends): agy may start the reply well after `hc send` returned, and a tick landing in between must not
    // turn the ping's own turn into "user activity" that resets the idle stretch and its ping budget.
    if (rt.keepalive.pendingPingAtMs !== null) {
      const pingTurnObserved =
        telemetry !== null &&
        rt.keepalive.lastPingStepIndex !== null &&
        telemetry.lastStepIndex > rt.keepalive.lastPingStepIndex;
      if (pingTurnObserved || now - rt.keepalive.pendingPingAtMs >= PING_ACK_GRACE_MS) {
        rt.keepalive.pendingPingAtMs = null;
      }
    }
    const modelFamily = classifyKeepaliveModelFamily(telemetry?.model);

    if (telemetry !== null) {
      if (rt.keepalive.lastPingStepIndex !== null && telemetry.lastStepIndex > rt.keepalive.lastPingStepIndex) {
        const prevPrompt = rt.keepalive.prevPromptTokensBeforePing;
        const pingSurvival =
          prevPrompt !== null && prevPrompt > 0
            ? Math.min(1, Math.max(0, telemetry.cacheReadTokens / prevPrompt))
            : telemetry.cacheHitRate;

        rt.keepalive.lastPingCacheHitRate = pingSurvival;
        rt.keepalive.lastPingStepIndex = null;
        rt.keepalive.prevPromptTokensBeforePing = null;
        rt.keepalive.lastNonKeepaliveStepIndex = telemetry.lastStepIndex;

        if (pingSurvival !== null && pingSurvival < PING_HIT_THRESHOLD) {
          if (rt.keepalive.downgradedTo120s) {
            rt.keepalive.abortedByCold120s = true;
            rt.keepalive.nextPingAtMs = null;
            rt.keepalive.currentIntervalSec = null;
          } else {
            rt.keepalive.downgradedTo120s = true;
            rt.keepalive.currentIntervalSec = KEEPALIVE_DOWNGRADE_SEC;
            if (rt.keepalive.pingsInCurrentIdle < config.keepalive.maxPingsPerIdle) {
              const anchor = rt.keepalive.lastPingAtMs ?? now;
              rt.keepalive.nextPingAtMs = computeNextPingAt(
                anchor,
                KEEPALIVE_DOWNGRADE_SEC,
                0,
                config.keepalive.jitterSec,
                random,
              );
            } else {
              rt.keepalive.nextPingAtMs = null;
            }
          }
        }
        store.markDirty();
      } else if (rt.keepalive.lastPingStepIndex === null) {
        if (
          rt.keepalive.lastNonKeepaliveStepIndex !== null &&
          telemetry.lastStepIndex > rt.keepalive.lastNonKeepaliveStepIndex
        ) {
          resetKeepaliveIdleStretch(rt);
          rt.keepalive.lastNonKeepaliveStepIndex = telemetry.lastStepIndex;
          store.markDirty();
        } else if (rt.keepalive.lastNonKeepaliveStepIndex === null) {
          rt.keepalive.lastNonKeepaliveStepIndex = telemetry.lastStepIndex;
        }
      }
    }

    rt.keepalive.inactiveReason = null;
    if (!enabled) {
      rt.keepalive.inactiveReason = "disabled";
      rt.keepalive.idleSinceMs = null;
      rt.keepalive.nextPingAtMs = null;
      rt.keepalive.currentIntervalSec = null;
      continue;
    }

    if (modelFamily === "unsupported" || modelFamily === "unknown") {
      // Keepalive only targets models whose prompt-cache economics were measured (Gemini 4, Claude); with no
      // model in the transcript yet there is nothing to prove a ping would pay off.
      rt.keepalive.inactiveReason = "model";
      rt.keepalive.nextPingAtMs = null;
      rt.keepalive.currentIntervalSec = null;
      continue;
    }

    if (telemetry?.compactedSinceReply) {
      // Compacted (by Idle-to-Compact, by the user or by agy) and no model reply since: there is nothing new to
      // compact, the usage on record is the size before compacting, and the new prefix is not cached yet. Wait for
      // the next real turn.
      rt.keepalive.inactiveReason = "compacted";
      rt.keepalive.nextPingAtMs = null;
      rt.keepalive.currentIntervalSec = null;
      continue;
    }

    const usedTokens = telemetry?.usedTokens ?? 0;

    if (rt.keepalive.abortedByCold120s) {
      rt.keepalive.inactiveReason = "cold";
      rt.keepalive.nextPingAtMs = null;
      // The cache already went cold. Idle-to-Compact runs right away, without the extra interval: the native /compact
      // pays one cold read now, the user would pay that same cold read on return anyway, and afterwards works on a
      // small context instead of re-reading the full one on every turn.
      await maybeIdleCompact(pane, rt, config, modelFamily, usedTokens, now, store, deps, { cacheCold: true });
      rt.keepalive.currentIntervalSec = null;
      continue;
    }

    if (usedTokens < config.keepalive.minTokensRoi) {
      rt.keepalive.inactiveReason = "min-tokens";
      rt.keepalive.nextPingAtMs = null;
      continue;
    }

    if (rt.keepalive.pingsInCurrentIdle >= config.keepalive.maxPingsPerIdle) {
      rt.keepalive.inactiveReason = "max-pings";
      rt.keepalive.nextPingAtMs = null;
      await maybeIdleCompact(pane, rt, config, modelFamily, usedTokens, now, store, deps);
      continue;
    }

    const intervalSec = resolveKeepaliveIntervalSec(
      config,
      modelFamily,
      rt.keepalive.downgradedTo120s,
      rt.keepalive.pingsInCurrentIdle,
    );
    if (intervalSec === null) {
      rt.keepalive.nextPingAtMs = null;
      rt.keepalive.currentIntervalSec = null;
      continue;
    }
    rt.keepalive.currentIntervalSec = intervalSec;

    if (rt.keepalive.idleSinceMs === null) {
      // Anchor the idle stretch to the last model turn whenever it is known, however old: an old anchor makes the
      // first ping overdue, and the lateness check below then refuses to ping an already expired cache.
      const plannerAt = telemetry?.lastPlannerCreatedAtMs ?? null;
      rt.keepalive.idleSinceMs = plannerAt !== null && plannerAt <= now ? plannerAt : now;
    }

    if (rt.keepalive.nextPingAtMs === null) {
      const anchor =
        rt.keepalive.pingsInCurrentIdle > 0 && rt.keepalive.lastPingAtMs !== null
          ? rt.keepalive.lastPingAtMs
          : rt.keepalive.idleSinceMs;
      rt.keepalive.nextPingAtMs = computeNextPingAt(
        anchor,
        intervalSec,
        0,
        config.keepalive.jitterSec,
        random,
      );
    }

    if (now >= rt.keepalive.nextPingAtMs && now - rt.keepalive.nextPingAtMs > latePingToleranceMs(deps.tickIntervalMs)) {
      // The ping is overdue by far more than a normal tick delay (machine slept, daemon was stopped, or the last
      // turn is simply too old): the prompt cache has most likely expired, and a ping now would pay a full prefill
      // to warm a cache nobody may come back to. Give up for this idle stretch; the next user turn resets it.
      rt.keepalive.abortedByCold120s = true;
      rt.keepalive.inactiveReason = "cold";
      rt.keepalive.nextPingAtMs = null;
      rt.keepalive.currentIntervalSec = null;
      store.markDirty();
      continue;
    }

    if (now >= rt.keepalive.nextPingAtMs) {
      try {
        const res = await warmPaneOnce(pane, deps, { waiting });
        if (res.ok) {
          warmedPanes.push(pane.pane_id);
          if (rt.keepalive.pingsInCurrentIdle < config.keepalive.maxPingsPerIdle) {
            const nextInterval = resolveKeepaliveIntervalSec(
              config,
              modelFamily,
              rt.keepalive.downgradedTo120s,
              rt.keepalive.pingsInCurrentIdle,
            );
            rt.keepalive.currentIntervalSec = nextInterval;
            rt.keepalive.nextPingAtMs =
              nextInterval !== null
                ? computeNextPingAt(now, nextInterval, 0, config.keepalive.jitterSec, random)
                : null;
          } else {
            rt.keepalive.nextPingAtMs = null;
          }
        }
      } catch {
        // Isolate per-pane send failure so other panes and monitors continue normally
      }
    }
  }

  store.save();
  return warmedPanes;
}
