import { useEffect, useRef, useState } from "react";
import type { AgyFixpackPaneStatus } from "../shared/types.ts";
import {
  compactPaneNow,
  fetchPaneStatus,
  installHooksNow,
  precomputePaneNow,
  togglePaneKeepalive,
  warmPaneNow,
} from "./api.ts";

interface ContextControlBarProps {
  paneId: string;
  agent: string | null | undefined;
  onOpenConfig: () => void;
  onToggleSidebar: () => void;
  onOpenQuickOpen: () => void;
}

function formatK(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return String(tokens);
}

/**
 * Compact HUD bar strictly rendered ONLY when `agent === "agy"`.
 * Uses chained visibility-aware polling + paneId sequence guards to prevent stale cross-pane flashes.
 */
export function ContextControlBar({
  paneId,
  agent,
  onOpenConfig,
  onToggleSidebar,
  onOpenQuickOpen,
}: ContextControlBarProps) {
  const [status, setStatus] = useState<AgyFixpackPaneStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const activePaneRef = useRef(paneId);
  activePaneRef.current = paneId;

  useEffect(() => {
    setStatus(null);
    setNotice(null);
    setBusy(null);
  }, [paneId]);

  useEffect(() => {
    if (agent !== "agy") return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;

    const schedule = (): void => {
      if (!alive) return;
      timer = setTimeout(() => { void poll(); }, 4000);
    };

    const poll = async (): Promise<void> => {
      if (!alive) return;
      if (typeof document !== "undefined" && document.hidden) {
        schedule();
        return;
      }
      controller?.abort();
      controller = new AbortController();
      const targetPane = paneId;
      try {
        const next = await fetchPaneStatus(targetPane, controller.signal);
        if (alive && activePaneRef.current === targetPane) {
          setStatus(next);
        }
      } catch {
        // ignore transient/aborted requests
      } finally {
        schedule();
      }
    };

    const onVisibility = (): void => {
      if (alive && !document.hidden) {
        if (timer) clearTimeout(timer);
        void poll();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [paneId, agent]);

  if (agent !== "agy") return null;

  const used = status?.telemetry?.usedTokens ?? 0;
  const cap = status?.contextCap ?? 400_000;
  const pct = Math.min(100, Math.round((used / Math.max(1, cap)) * 100));
  const barTone = pct >= 95 ? "is-crit" : pct >= 80 ? "is-warn" : "";
  const hitRate = status?.telemetry?.cacheHitRate;
  const prePhase = status?.precompute.phase ?? "idle";
  const keepaliveOn = status?.keepalive.effectiveEnabled ?? false;
  const keepaliveInfo = status?.keepalive;
  const keepaliveStateLabel = keepaliveInfo?.abortedByCold120s
    ? "cold-stop"
    : keepaliveInfo?.downgradedTo120s
      ? "120s"
      : keepaliveInfo?.currentIntervalSec
        ? `${keepaliveInfo.currentIntervalSec}s`
        : null;
  const keepaliveTooltipParts = [
    `Toggle auto cache keep-warm (${keepaliveInfo?.pingsInCurrentIdle ?? 0}/${keepaliveInfo?.maxPingsPerIdle ?? 5})`,
    `model: ${keepaliveInfo?.modelFamily ?? "unknown"}`,
    keepaliveInfo?.currentIntervalSec ? `interval: ${keepaliveInfo.currentIntervalSec}s` : null,
    keepaliveInfo?.downgradedTo120s ? "downgraded to 120s after cache miss" : null,
    keepaliveInfo?.abortedByCold120s ? "aborted after cold 120s miss" : null,
    keepaliveInfo?.lastPingCacheHitRate !== null && keepaliveInfo?.lastPingCacheHitRate !== undefined
      ? `last ping hit: ${Math.round(keepaliveInfo.lastPingCacheHitRate * 100)}%`
      : null,
    keepaliveInfo?.estimatedPingCostTokens
      ? `est. ping cost: ~${formatK(keepaliveInfo.estimatedPingCostTokens)} tok`
      : null,
  ].filter(Boolean);
  const keepaliveTitle = keepaliveTooltipParts.join(" · ");
  const hooksInstalled = status?.hooks.installed ?? false;

  const runAction = async (label: string, fn: () => Promise<string>): Promise<void> => {
    const targetPane = paneId;
    setBusy(label);
    setNotice(null);
    try {
      const msg = await fn();
      if (activePaneRef.current !== targetPane) return;
      setNotice(msg);
      const refreshed = await fetchPaneStatus(targetPane);
      if (activePaneRef.current === targetPane) setStatus(refreshed);
    } catch (err) {
      if (activePaneRef.current === targetPane) {
        setNotice(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activePaneRef.current === targetPane) setBusy(null);
    }
  };

  return (
    <div className="agy-fixpack-hud" role="region" aria-label="agy-fixpack controls">
      <div className="agy-fixpack-meter" title={`Context ${used.toLocaleString()} / ${cap.toLocaleString()} tokens (${status?.telemetry?.source ?? "idle"})`}>
        <strong>{formatK(used)} / {formatK(cap)}</strong>
        <div className="agy-fixpack-bar-track">
          <div className={`agy-fixpack-bar-fill ${barTone}`} style={{ width: `${pct}%` }} />
        </div>
      </div>

      <span className="agy-fixpack-chip" title="Current in-session compaction generation">
        Gen #{status?.generation ?? 1}
      </span>

      {hitRate !== null && hitRate !== undefined && (
        <span className="agy-fixpack-chip" title="Implicit prompt cache hit rate">
          Cache {Math.round(hitRate * 100)}%
        </span>
      )}

      <span
        className={`agy-fixpack-chip ${prePhase === "ready" ? "is-ready" : prePhase === "precomputing" ? "is-working" : ""}`}
        title={`Background precompute threshold: ${formatK(status?.precomputeThreshold ?? 340_000)}`}
      >
        Pre: {prePhase}
      </span>

      {(status?.alerts.length ?? 0) > 0 && (
        <span className="agy-fixpack-chip is-alert" title={status?.alerts.at(-1)?.message}>
          Alert ({status?.alerts.length})
        </span>
      )}

      <button
        type="button"
        className="agy-fixpack-btn is-primary"
        disabled={busy !== null || status?.compacting}
        onClick={() => void runAction("compact", async () => (await compactPaneNow(paneId)).message)}
      >
        {busy === "compact" || status?.compacting ? "Compacting…" : "Compact Now"}
      </button>

      <button
        type="button"
        className="agy-fixpack-btn"
        disabled={busy !== null}
        title="Run background 4-layer handoff precomputation now"
        onClick={() => void runAction("precompute", async () => {
          const r = await precomputePaneNow(paneId);
          return r.ok ? (r.usedFallback ? "Precompute ready (L0/L2 fallback)" : "Precompute ready") : "Precompute skipped";
        })}
      >
        Precompute
      </button>

      <button
        type="button"
        className="agy-fixpack-btn"
        disabled={busy !== null}
        title="Send one silent cache keep-warm heartbeat now"
        onClick={() => void runAction("warm", async () => {
          const r = await warmPaneNow(paneId);
          return r.ok ? `Warmed (${r.tag})` : (r.reason ?? "Skipped");
        })}
      >
        Warm 1×
      </button>

      <button
        type="button"
        className={`agy-fixpack-btn ${keepaliveOn ? "is-active" : ""}`}
        disabled={busy !== null}
        title={keepaliveTitle}
        onClick={() => void runAction("keepalive", async () => {
          await togglePaneKeepalive(paneId, !keepaliveOn);
          return !keepaliveOn ? "Keepalive ON" : "Keepalive OFF";
        })}
      >
        Keepalive {keepaliveOn ? "ON" : "OFF"}{keepaliveStateLabel ? ` (${keepaliveStateLabel})` : ""}
      </button>

      {keepaliveOn && (keepaliveInfo?.downgradedTo120s || keepaliveInfo?.abortedByCold120s || keepaliveInfo?.modelFamily === "unsupported") && (
        <span
          className={`agy-fixpack-chip ${keepaliveInfo.abortedByCold120s ? "is-alert" : "is-working"}`}
          title={keepaliveTitle}
        >
          {keepaliveInfo.abortedByCold120s
            ? "KA Aborted (120s cold)"
            : keepaliveInfo.modelFamily === "unsupported"
              ? "KA Skip (model)"
              : `KA 120s${keepaliveInfo.estimatedPingCostTokens ? ` ~${formatK(keepaliveInfo.estimatedPingCostTokens)}` : ""}`}
        </span>
      )}

      <button
        type="button"
        className="agy-fixpack-btn"
        disabled={busy !== null}
        title={hooksInstalled ? `Hooks active (${status?.hooks.installedKeys.join(", ")})` : "Click to install agy-fixpack hooks"}
        onClick={() => void runAction("hooks", async () => {
          const r = await installHooksNow();
          return `Hooks installed (${r.hooks.installedKeys.length})`;
        })}
      >
        <span className={`agy-fixpack-dot ${hooksInstalled ? "is-ok" : ""}`} />
        Hooks
      </button>

      <button type="button" className="agy-fixpack-btn" title="Quick Open (Alt+P)" onClick={onOpenQuickOpen}>
        Quick Open
      </button>

      <button type="button" className="agy-fixpack-btn" title="Workspace Explorer (Alt+Shift+E)" onClick={onToggleSidebar}>
        Explorer
      </button>

      <button type="button" className="agy-fixpack-btn" onClick={onOpenConfig}>
        Setup
      </button>

      {notice && <span className="agy-fixpack-chip">{notice}</span>}
    </div>
  );
}
