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
import { createHerdrBridge, hasPendingPromptDraft, type HerdrBridge } from "./herdr-bridge.ts";
import { getAgyFixpackState, type AgyFixpackState } from "./state.ts";

export interface KeepaliveDeps {
  store?: AgyFixpackState;
  bridge?: HerdrBridge;
  sendPing?: (paneId: string, text: string) => Promise<void>;
  readScreen?: (paneId: string) => Promise<string | null>;
  now?: () => number;
  random?: () => number;
  /** Idle-to-Compact hook (F3); the daemon wires this to executeCompactionForPane. */
  idleCompact?: (pane: HerdrPane) => Promise<unknown>;
}

/** Grace window during which a `working` status is attributed to our own keepalive heartbeat reply. */
const PING_ACK_GRACE_MS = 45_000;
/** Maximum age of `lastPlannerCreatedAtMs` to use as the strict first-ping idle anchor (30 min). */
const FRESH_ANCHOR_MAX_AGE_MS = 30 * 60 * 1000;
/** Minimum cache survival ratio to count a keepalive ping as a cache hit. */
const PING_HIT_THRESHOLD = 0.5;

const GEMINI4_MODEL_RE = /gemini[-_\s]?4(?:$|[^0-9])|(?:^|[\s_\-/])(?:hydrogen|helium|lithium|neon|argon)(?:$|[\s_()\-/])/i;
const CLAUDE_MODEL_RE = /claude|sonnet|opus|haiku/i;

export function classifyKeepaliveModelFamily(model: string | null | undefined): KeepaliveModelFamily {
  if (!model || !model.trim()) return "unknown";
  const normalized = model.trim();
  if (GEMINI4_MODEL_RE.test(normalized)) return "gemini-4";
  if (CLAUDE_MODEL_RE.test(normalized)) return "claude";
  return "unsupported";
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
  return `${KEEPALIVE_MARKER_PREFIX}${tagId}] Silent cache keep-warm heartbeat. Reply with exactly: OK`;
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
): Promise<{ ok: boolean; tag: string | null; reason?: string }> {
  if (pane.agent !== "agy") {
    return { ok: false, tag: null, reason: "Refused: keepalive is strictly restricted to agy panes." };
  }
  if (!isPaneIdleReady(pane)) {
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

    if (pane.agent_status === "working") {
      const withinSelfPingWindow =
        rt.keepalive.pendingPingAtMs !== null && now - rt.keepalive.pendingPingAtMs < PING_ACK_GRACE_MS;
      if (withinSelfPingWindow) {
        continue;
      }
      resetKeepaliveIdleStretch(rt);
      store.markDirty();
      continue;
    }

    if (!isPaneIdleReady(pane)) {
      rt.keepalive.nextPingAtMs = null;
      continue;
    }

    if (rt.keepalive.pendingPingAtMs !== null && now - rt.keepalive.pendingPingAtMs >= 1000) {
      rt.keepalive.pendingPingAtMs = null;
    }

    const telemetry = rt.telemetry;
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

    if (modelFamily === "unsupported") {
      // Keepalive only targets models whose prompt-cache economics were measured (Gemini 4, Claude).
      rt.keepalive.inactiveReason = "model";
      rt.keepalive.nextPingAtMs = null;
      rt.keepalive.currentIntervalSec = null;
      continue;
    }

    if (rt.keepalive.abortedByCold120s) {
      rt.keepalive.inactiveReason = "cold";
      rt.keepalive.nextPingAtMs = null;
      rt.keepalive.currentIntervalSec = null;
      continue;
    }

    const usedTokens = telemetry?.usedTokens ?? 0;
    if (usedTokens < config.keepalive.minTokensRoi) {
      rt.keepalive.inactiveReason = "min-tokens";
      rt.keepalive.nextPingAtMs = null;
      continue;
    }

    if (rt.keepalive.pingsInCurrentIdle >= config.keepalive.maxPingsPerIdle) {
      rt.keepalive.inactiveReason = "max-pings";
      rt.keepalive.nextPingAtMs = null;
      // F3 Idle-to-Compact: the user stayed away through every allowed ping plus one more interval.
      const lastInterval = (rt.keepalive.currentIntervalSec ?? resolveKeepaliveIntervalSec(config, modelFamily, rt.keepalive.downgradedTo120s, 0) ?? 0) * 1000;
      const cooldownOk = rt.lastCompactedAtMs === null || now - rt.lastCompactedAtMs >= config.compactCooldownMs;
      if (
        config.keepalive.compactOnMaxPings &&
        deps.idleCompact &&
        !rt.compacting &&
        cooldownOk &&
        (rt.keepalive.idleCompactRequestedAtMs ?? null) === null &&
        usedTokens > config.rawUserTailTokens &&
        rt.keepalive.lastPingAtMs !== null &&
        lastInterval > 0 &&
        now - rt.keepalive.lastPingAtMs >= lastInterval
      ) {
        rt.keepalive.idleCompactRequestedAtMs = now;
        store.markDirty();
        try {
          await deps.idleCompact(pane);
        } catch {
          // compaction failures are reported by the controller; never break the keepalive loop
        }
      }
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
      const plannerAt = telemetry?.lastPlannerCreatedAtMs ?? null;
      if (plannerAt !== null && plannerAt <= now && now - plannerAt <= FRESH_ANCHOR_MAX_AGE_MS) {
        rt.keepalive.idleSinceMs = plannerAt;
      } else {
        rt.keepalive.idleSinceMs = now;
      }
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

    if (now >= rt.keepalive.nextPingAtMs) {
      try {
        const res = await warmPaneOnce(pane, deps);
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
