import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  clampContextCap,
  DEFAULT_AGY_FIXPACK_CONFIG,
  DEFAULT_AUTO_APPROVE_JUDGE_CONFIG,
  DEFAULT_STATUSLINE_CONFIG,
  type AgyFixpackConfig,
  type AgyFixpackPaneRuntime,
  type PaneSegment,
  type PrecomputedHandoff,
  type SafetyAlert,
  type StatusLinePreset,
  type TokenTelemetry,
} from "../shared/types.ts";

export interface SafetyLogOffsetState {
  offset: number;
  dev: number;
  ino: number;
  updatedAtMs: number;
  /** Log file mtime when last scanned; newer logs win when the persisted offset table is trimmed. */
  mtimeMs?: number;
}

/** Maximum number of log offsets persisted in state.json. */
export const MAX_PERSISTED_SAFETY_LOG_OFFSETS = 64;
/** Maximum number of compacted session ids remembered per pane. */
const MAX_COMPACTED_SESSION_IDS = 32;

interface PersistedCloudSafetyState {
  /** Per-minute buckets `[minuteStartMs, count]` so a 5 h window of thousands of events stays small on disk. */
  sirFlashLiteBuckets?: Array<[number, number]>;
  severeInternalRisksTimestamps?: number[];
  lastSirAlertAtMs?: number | null;
  lastSevereRiskAlertAtMs?: number | null;
  lastSirTriggerAlertAtMs?: number | null;
}

function toMinuteBuckets(timestamps: readonly number[]): Array<[number, number]> {
  const buckets = new Map<number, number>();
  for (const ts of timestamps) {
    if (!Number.isFinite(ts)) continue;
    const minute = Math.floor(ts / 60_000) * 60_000;
    buckets.set(minute, (buckets.get(minute) ?? 0) + 1);
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]);
}

function fromMinuteBuckets(raw: unknown, max: number): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [minute, count] = entry as [unknown, unknown];
    if (typeof minute !== "number" || !Number.isFinite(minute) || typeof count !== "number" || !Number.isFinite(count)) continue;
    for (let i = 0; i < Math.min(Math.floor(count), max); i += 1) out.push(minute);
  }
  return out.slice(-max);
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export interface CloudSafetyState {
  sirFlashLiteTimestamps: number[];
  severeInternalRisksTimestamps: number[];
  lastSirAlertAtMs: number | null;
  lastSevereRiskAlertAtMs: number | null;
  lastSirTriggerAlertAtMs?: number | null;
}

interface PersistedState {
  version: 1;
  /** Legacy read-only fallback; authoritative user config lives exclusively in `config.json`. */
  config?: Partial<AgyFixpackConfig>;
  safetyLogOffsets?: Record<string, SafetyLogOffsetState>;
  alerts?: Record<string, SafetyAlert[]>;
  cloudSafety?: PersistedCloudSafetyState;
  panes: Record<
    string,
    {
      generation: number;
      segments: PaneSegment[];
      keepaliveEnabledOverride: boolean | null;
      keepalivePingsInCurrentIdle?: number;
      keepaliveIdleSinceMs?: number | null;
      keepaliveLastPingAtMs?: number | null;
      keepaliveTotalPings?: number;
      keepaliveCurrentIntervalSec?: number | null;
      keepaliveDowngradedTo120s?: boolean;
      keepaliveAbortedByCold120s?: boolean;
      keepaliveLastPingCacheHitRate?: number | null;
      keepaliveLastPingStepIndex?: number | null;
      keepalivePrevPromptTokensBeforePing?: number | null;
      keepaliveLastNonKeepaliveStepIndex?: number | null;
      keepaliveIdleCompactRequestedAtMs?: number | null;
      lastCompactedAtMs: number | null;
      compactedSessionIds?: string[];
      /** Read-only status view consumed by the statusLine hook (never read back by the daemon). */
      sessionId?: string | null;
      cwd?: string | null;
      keepalive?: {
        enabled: boolean;
        currentIntervalSec: number | null;
        downgradedTo120s: boolean;
        abortedByCold120s: boolean;
        pingsInCurrentIdle: number;
        lastPingAtMs: number | null;
        inactiveReason?: string | null;
      };
      precompute?: { phase: string; error: string | null };
      compacting?: boolean;
      lastError?: string | null;
    }
  >;
  /** Daemon liveness heartbeat (absent or stale = Tier 2 offline). */
  daemon?: DaemonHeartbeat | null;
}

export interface DaemonHeartbeat {
  pid: number;
  heartbeatAtMs: number;
  intervalMs: number;
}

export interface SafetyPaneSample {
  sessionId: string | null;
  atMs: number;
  tokens: number;
  rateLimitTimestamps: number[];
  lastSeenStepIndex: number;
  lastRateLimitAlertAtMs?: number | null;
}

export function defaultAgyFixpackStateDir(home: string = homedir()): string {
  const envDir = process.env["AGY_FIXPACK_STATE_DIR"];
  if (envDir && envDir.trim()) return envDir.trim();
  return join(home, ".local", "state", "agy-fixpack");
}

function expandShortPathSafe(p: string): string {
  try {
    if (existsSync(p)) {
      return (typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p)).replace(/[\\/]+$/, "");
    }
    const parent = dirname(p);
    if (parent && parent !== p && existsSync(parent)) {
      const realParent = typeof realpathSync.native === "function" ? realpathSync.native(parent) : realpathSync(parent);
      return join(realParent, basename(p));
    }
  } catch {
    // fallback to original path
  }
  return p;
}

export function resolveAgyFixpackPluginDir(stateDir: string): string {
  const clean = expandShortPathSafe(stateDir.replace(/[\\/]+$/, ""));
  return /^(?:agy-fixpack|agy-fi~\d+)$/i.test(basename(clean)) ? clean : join(clean, "agy-fixpack");
}

function resolvePluginDir(stateDir: string): string {
  return resolveAgyFixpackPluginDir(stateDir);
}

const VALID_STATUSLINE_PRESETS = new Set<StatusLinePreset>(["compact", "balanced", "full"]);

function mergeConfig(partial: Partial<AgyFixpackConfig> | undefined): AgyFixpackConfig {
  const base = DEFAULT_AGY_FIXPACK_CONFIG;
  if (!partial) return structuredClone(base);

  const contextCap =
    typeof partial.contextCap === "number" && Number.isFinite(partial.contextCap)
      ? clampContextCap(partial.contextCap)
      : base.contextCap;
  const rawLead =
    typeof partial.precomputeLead === "number" && Number.isFinite(partial.precomputeLead) && partial.precomputeLead >= 10_000
      ? Math.floor(partial.precomputeLead)
      : base.precomputeLead;
  // Scale lead smoothly for smaller caps (e.g. 100k cap -> max 30k lead -> triggers at 70k; 400k cap -> keeps 60k -> 340k)
  const maxLeadForCap = Math.max(10_000, Math.min(contextCap - 20_000, Math.floor(contextCap * 0.3)));
  const precomputeLead = Math.min(rawLead, maxLeadForCap);

  const intervalsSec =
    Array.isArray(partial.keepalive?.intervalsSec) &&
    partial.keepalive.intervalsSec.length > 0 &&
    partial.keepalive.intervalsSec.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 30)
      ? partial.keepalive.intervalsSec.map((v) => Math.floor(v))
      : [...base.keepalive.intervalsSec];

  const sl = partial.statusline;
  const statuslinePreset: StatusLinePreset =
    sl?.preset && VALID_STATUSLINE_PRESETS.has(sl.preset) ? sl.preset : DEFAULT_STATUSLINE_CONFIG.preset;

  return {
    contextCap,
    precomputeLead,
    // The verbatim user tail must stay well inside the cap (20k tail on a 30k cap would overflow the next generation).
    rawUserTailTokens: Math.min(
      typeof partial.rawUserTailTokens === "number" && Number.isFinite(partial.rawUserTailTokens) && partial.rawUserTailTokens >= 2_000
        ? Math.floor(partial.rawUserTailTokens)
        : base.rawUserTailTokens,
      Math.max(2_000, Math.floor(contextCap * 0.25)),
    ),
    autoCompact: typeof partial.autoCompact === "boolean" ? partial.autoCompact : base.autoCompact,
    compactCooldownMs:
      typeof partial.compactCooldownMs === "number" && Number.isFinite(partial.compactCooldownMs) && partial.compactCooldownMs >= 5_000
        ? Math.floor(partial.compactCooldownMs)
        : base.compactCooldownMs,
    strategy: partial.strategy === "native-compact" ? "native-compact" : "clear-splice",
    summarizer: {
      backend:
        partial.summarizer?.backend === "openai-compatible"
          ? "openai-compatible"
          : partial.summarizer?.backend === "agy-cli"
            ? "agy-cli"
            : "in-session-cached",
      agyModel:
        typeof partial.summarizer?.agyModel === "string" && partial.summarizer.agyModel.trim()
          ? partial.summarizer.agyModel.trim()
          : base.summarizer.agyModel,
      apiBaseUrl: typeof partial.summarizer?.apiBaseUrl === "string" ? partial.summarizer.apiBaseUrl.trim() : base.summarizer.apiBaseUrl,
      apiKeyEnv:
        typeof partial.summarizer?.apiKeyEnv === "string" && partial.summarizer.apiKeyEnv.trim()
          ? partial.summarizer.apiKeyEnv.trim()
          : base.summarizer.apiKeyEnv,
      apiModel:
        typeof partial.summarizer?.apiModel === "string" && partial.summarizer.apiModel.trim()
          ? partial.summarizer.apiModel.trim()
          : base.summarizer.apiModel,
      timeoutMs:
        typeof partial.summarizer?.timeoutMs === "number" && Number.isFinite(partial.summarizer.timeoutMs) && partial.summarizer.timeoutMs >= 5_000
          ? Math.floor(partial.summarizer.timeoutMs)
          : base.summarizer.timeoutMs,
    },
    keepalive: {
      enabled: typeof partial.keepalive?.enabled === "boolean" ? partial.keepalive.enabled : base.keepalive.enabled,
      intervalsSec,
      maxPingsPerIdle:
        typeof partial.keepalive?.maxPingsPerIdle === "number" &&
        Number.isFinite(partial.keepalive.maxPingsPerIdle) &&
        partial.keepalive.maxPingsPerIdle >= 1 &&
        partial.keepalive.maxPingsPerIdle <= 20
          ? Math.floor(partial.keepalive.maxPingsPerIdle)
          : base.keepalive.maxPingsPerIdle,
      minTokensRoi:
        typeof partial.keepalive?.minTokensRoi === "number" && Number.isFinite(partial.keepalive.minTokensRoi) && partial.keepalive.minTokensRoi >= 0
          ? Math.floor(partial.keepalive.minTokensRoi)
          : base.keepalive.minTokensRoi,
      jitterSec:
        typeof partial.keepalive?.jitterSec === "number" &&
        Number.isFinite(partial.keepalive.jitterSec) &&
        partial.keepalive.jitterSec >= 0 &&
        partial.keepalive.jitterSec <= 60
          ? Math.floor(partial.keepalive.jitterSec)
          : base.keepalive.jitterSec,
      compactOnMaxPings:
        typeof partial.keepalive?.compactOnMaxPings === "boolean" ? partial.keepalive.compactOnMaxPings : base.keepalive.compactOnMaxPings,
    },
    statusline: {
      enabled: typeof sl?.enabled === "boolean" ? sl.enabled : DEFAULT_STATUSLINE_CONFIG.enabled,
      preset: statuslinePreset,
      stackWithDefault:
        typeof sl?.stackWithDefault === "boolean" ? sl.stackWithDefault : DEFAULT_STATUSLINE_CONFIG.stackWithDefault,
      showTps: typeof sl?.showTps === "boolean" ? sl.showTps : DEFAULT_STATUSLINE_CONFIG.showTps,
      showDailyStats: typeof sl?.showDailyStats === "boolean" ? sl.showDailyStats : DEFAULT_STATUSLINE_CONFIG.showDailyStats,
      showQuota: typeof sl?.showQuota === "boolean" ? sl.showQuota : DEFAULT_STATUSLINE_CONFIG.showQuota,
      showTier2Status: typeof sl?.showTier2Status === "boolean" ? sl.showTier2Status : DEFAULT_STATUSLINE_CONFIG.showTier2Status,
    },
    autoApproveJudge: {
      enabled:
        typeof partial.autoApproveJudge?.enabled === "boolean"
          ? partial.autoApproveJudge.enabled
          : DEFAULT_AUTO_APPROVE_JUDGE_CONFIG.enabled,
      baseUrl:
        typeof partial.autoApproveJudge?.baseUrl === "string"
          ? partial.autoApproveJudge.baseUrl.trim()
          : DEFAULT_AUTO_APPROVE_JUDGE_CONFIG.baseUrl,
      apiKeyEnv:
        typeof partial.autoApproveJudge?.apiKeyEnv === "string"
          ? partial.autoApproveJudge.apiKeyEnv.trim()
          : DEFAULT_AUTO_APPROVE_JUDGE_CONFIG.apiKeyEnv,
      model:
        typeof partial.autoApproveJudge?.model === "string" && partial.autoApproveJudge.model.trim()
          ? partial.autoApproveJudge.model.trim()
          : DEFAULT_AUTO_APPROVE_JUDGE_CONFIG.model,
      reasoningEffort:
        typeof partial.autoApproveJudge?.reasoningEffort === "string"
          ? partial.autoApproveJudge.reasoningEffort.trim()
          : DEFAULT_AUTO_APPROVE_JUDGE_CONFIG.reasoningEffort,
      stage2ReasoningEffort:
        typeof partial.autoApproveJudge?.stage2ReasoningEffort === "string"
          ? partial.autoApproveJudge.stage2ReasoningEffort.trim()
          : DEFAULT_AUTO_APPROVE_JUDGE_CONFIG.stage2ReasoningEffort,
      fallback:
        partial.autoApproveJudge?.fallback === "deny"
          ? "deny"
          : DEFAULT_AUTO_APPROVE_JUDGE_CONFIG.fallback,
      timeoutMs:
        typeof partial.autoApproveJudge?.timeoutMs === "number" &&
        Number.isFinite(partial.autoApproveJudge.timeoutMs) &&
        partial.autoApproveJudge.timeoutMs >= 1_000
          ? Math.min(30_000, Math.floor(partial.autoApproveJudge.timeoutMs))
          : DEFAULT_AUTO_APPROVE_JUDGE_CONFIG.timeoutMs,
      cacheTtlSec:
        typeof partial.autoApproveJudge?.cacheTtlSec === "number" &&
        Number.isFinite(partial.autoApproveJudge.cacheTtlSec) &&
        partial.autoApproveJudge.cacheTtlSec >= 0
          ? Math.min(86_400, Math.floor(partial.autoApproveJudge.cacheTtlSec))
          : DEFAULT_AUTO_APPROVE_JUDGE_CONFIG.cacheTtlSec,
    },
    stopGuard: {
      verifyCmd: typeof partial.stopGuard?.verifyCmd === "string" ? partial.stopGuard.verifyCmd.trim() : base.stopGuard.verifyCmd,
    },
    autoApproveRules: {
      allowCommandPrefixes: normalizePrefixList(partial.autoApproveRules?.allowCommandPrefixes),
      excludeCommandPrefixes: normalizePrefixList(partial.autoApproveRules?.excludeCommandPrefixes),
    },
  };
}

function normalizePrefixList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const t = v.trim().replace(/\s+/g, " ");
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 200);
}

export class AgyFixpackState {
  readonly stateDir: string;
  readonly pluginDir: string;
  readonly stateFile: string;
  readonly configFile: string;
  readonly alertsLogFile: string;
  readonly persist: boolean;
  private dirty = false;
  private lastConfigStatSig = "";
  private config: AgyFixpackConfig;
  private panes = new Map<string, AgyFixpackPaneRuntime>();
  private precomputed = new Map<string, PrecomputedHandoff>();
  private daemonHeartbeat: DaemonHeartbeat | null = null;
  private alerts = new Map<string, SafetyAlert[]>();
  /** Per-instance in-flight precompute promises (avoids module-global cross-server leakage). */
  readonly inFlightPrecomputes = new Map<string, Promise<PrecomputedHandoff | null>>();
  /** Running compactions (summary -> /clear -> bootstrap); shutdown and `--once` wait for these. */
  readonly inFlightCompactions = new Set<Promise<unknown>>();
  /** Per-instance safety monitor samples (evicted with closed panes). */
  readonly safetySamples = new Map<string, SafetyPaneSample>();
  /** Incremental byte offsets for Antigravity cli-*.log / language_server.log safety scans. */
  readonly safetyLogOffsets = new Map<string, SafetyLogOffsetState>();
  /** Rolling event state for cloud safety monitor (sir_flash_lite & severe_internal_risks_agy). */
  readonly cloudSafetyState: CloudSafetyState = {
    sirFlashLiteTimestamps: [],
    severeInternalRisksTimestamps: [],
    lastSirAlertAtMs: null,
    lastSevereRiskAlertAtMs: null,
    lastSirTriggerAlertAtMs: null,
  };

  constructor(stateDir: string = defaultAgyFixpackStateDir(), options?: { persist?: boolean }) {
    this.stateDir = stateDir;
    this.pluginDir = resolvePluginDir(stateDir);
    this.stateFile = join(this.pluginDir, "state.json");
    this.configFile = join(this.pluginDir, "config.json");
    this.alertsLogFile = join(this.pluginDir, "alerts.jsonl");
    this.persist = options?.persist ?? true;
    this.config = structuredClone(DEFAULT_AGY_FIXPACK_CONFIG);
    if (this.persist) this.load();
  }

  /**
   * Reloads user configuration strictly from `config.json` when modified on disk.
   * Ensures a running daemon always honors live CLI config changes and never overwrites them.
   */
  reloadConfigFromDisk(force = false): boolean {
    if (!this.persist) return false;
    if (!existsSync(this.configFile)) return false;
    try {
      const st = statSync(this.configFile);
      const sig = `${st.mtimeMs}:${st.size}`;
      if (!force && sig === this.lastConfigStatSig) return false;
      const parsed = JSON.parse(readFileSync(this.configFile, "utf8")) as Partial<AgyFixpackConfig>;
      this.config = mergeConfig(parsed);
      this.lastConfigStatSig = sig;
      return true;
    } catch {
      return false;
    }
  }

  private saveConfig(): void {
    if (!this.persist) return;
    const cfgTmp = `${this.configFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      mkdirSync(this.pluginDir, { recursive: true });
      writeFileSync(cfgTmp, JSON.stringify(this.config, null, 2) + "\n", "utf8");
      renameSync(cfgTmp, this.configFile);
      try {
        const st = statSync(this.configFile);
        this.lastConfigStatSig = `${st.mtimeMs}:${st.size}`;
      } catch {
        this.lastConfigStatSig = "";
      }
    } catch {
      try { rmSync(cfgTmp, { force: true }); } catch {}
    }
  }

  private load(): void {
    let legacyConfig: Partial<AgyFixpackConfig> | undefined;
    if (existsSync(this.stateFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.stateFile, "utf8")) as Partial<PersistedState>;
        if (parsed.config && typeof parsed.config === "object") {
          legacyConfig = parsed.config;
        }
        if (parsed.safetyLogOffsets && typeof parsed.safetyLogOffsets === "object") {
          for (const [filePath, entry] of Object.entries(parsed.safetyLogOffsets)) {
            if (
              entry &&
              typeof entry.offset === "number" &&
              Number.isFinite(entry.offset) &&
              entry.offset >= 0
            ) {
              this.safetyLogOffsets.set(filePath, {
                offset: Math.floor(entry.offset),
                dev: typeof entry.dev === "number" ? entry.dev : 0,
                ino: typeof entry.ino === "number" ? entry.ino : 0,
                updatedAtMs: typeof entry.updatedAtMs === "number" ? entry.updatedAtMs : 0,
                ...(typeof entry.mtimeMs === "number" ? { mtimeMs: entry.mtimeMs } : {}),
              });
            }
          }
        }
        if (parsed.cloudSafety && typeof parsed.cloudSafety === "object") {
          const cs = parsed.cloudSafety;
          this.cloudSafetyState.sirFlashLiteTimestamps = fromMinuteBuckets(cs.sirFlashLiteBuckets, 6_000);
          this.cloudSafetyState.severeInternalRisksTimestamps = Array.isArray(cs.severeInternalRisksTimestamps)
            ? cs.severeInternalRisksTimestamps.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).slice(-200)
            : [];
          this.cloudSafetyState.lastSirAlertAtMs = finiteOrNull(cs.lastSirAlertAtMs);
          this.cloudSafetyState.lastSevereRiskAlertAtMs = finiteOrNull(cs.lastSevereRiskAlertAtMs);
          this.cloudSafetyState.lastSirTriggerAlertAtMs = finiteOrNull(cs.lastSirTriggerAlertAtMs);
        }
        if (parsed.alerts && typeof parsed.alerts === "object") {
          for (const [paneId, list] of Object.entries(parsed.alerts)) {
            if (Array.isArray(list)) {
              this.alerts.set(paneId, list.slice(-20));
            }
          }
        }
        if (parsed.panes && typeof parsed.panes === "object") {
          for (const [paneId, saved] of Object.entries(parsed.panes)) {
            const runtime = this.ensurePane(paneId);
            runtime.generation = typeof saved.generation === "number" && saved.generation >= 1 ? saved.generation : 1;
            runtime.segments = Array.isArray(saved.segments) ? saved.segments : [];
            runtime.keepalive.enabledOverride =
              typeof saved.keepaliveEnabledOverride === "boolean" ? saved.keepaliveEnabledOverride : null;
            runtime.keepalive.pingsInCurrentIdle =
              typeof saved.keepalivePingsInCurrentIdle === "number" ? saved.keepalivePingsInCurrentIdle : 0;
            runtime.keepalive.idleSinceMs =
              typeof saved.keepaliveIdleSinceMs === "number" ? saved.keepaliveIdleSinceMs : null;
            runtime.keepalive.lastPingAtMs =
              typeof saved.keepaliveLastPingAtMs === "number" ? saved.keepaliveLastPingAtMs : null;
            runtime.keepalive.totalPings =
              typeof saved.keepaliveTotalPings === "number" ? saved.keepaliveTotalPings : 0;
            runtime.keepalive.currentIntervalSec =
              typeof saved.keepaliveCurrentIntervalSec === "number" ? saved.keepaliveCurrentIntervalSec : null;
            runtime.keepalive.downgradedTo120s = saved.keepaliveDowngradedTo120s === true;
            runtime.keepalive.abortedByCold120s = saved.keepaliveAbortedByCold120s === true;
            runtime.keepalive.lastPingCacheHitRate =
              typeof saved.keepaliveLastPingCacheHitRate === "number" ? saved.keepaliveLastPingCacheHitRate : null;
            runtime.keepalive.lastPingStepIndex =
              typeof saved.keepaliveLastPingStepIndex === "number" ? saved.keepaliveLastPingStepIndex : null;
            runtime.keepalive.prevPromptTokensBeforePing =
              typeof saved.keepalivePrevPromptTokensBeforePing === "number" ? saved.keepalivePrevPromptTokensBeforePing : null;
            runtime.keepalive.lastNonKeepaliveStepIndex =
              typeof saved.keepaliveLastNonKeepaliveStepIndex === "number" ? saved.keepaliveLastNonKeepaliveStepIndex : null;
            runtime.keepalive.idleCompactRequestedAtMs =
              typeof saved.keepaliveIdleCompactRequestedAtMs === "number" ? saved.keepaliveIdleCompactRequestedAtMs : null;
            runtime.lastCompactedAtMs = typeof saved.lastCompactedAtMs === "number" ? saved.lastCompactedAtMs : null;
            runtime.compactedSessionIds = Array.isArray(saved.compactedSessionIds)
              ? saved.compactedSessionIds.filter((v): v is string => typeof v === "string" && v.length > 0).slice(-MAX_COMPACTED_SESSION_IDS)
              : [];
            // Persisted agy working directory survives daemon restarts (otherwise compaction falls back to the pane's launch dir).
            runtime.cwd = typeof saved.cwd === "string" && saved.cwd ? saved.cwd : null;
            const lastSeg = runtime.segments.at(-1);
            // An explicit `sessionId: null` means the pane was deliberately unbound (e.g. /clear rotation could not be
            // confirmed); never re-attach that segment, nor a session that was already compacted away.
            const explicitlyUnbound = "sessionId" in saved && saved.sessionId === null;
            if (lastSeg && !explicitlyUnbound && !runtime.compactedSessionIds.includes(lastSeg.sessionId)) {
              runtime.sessionId = lastSeg.sessionId;
              runtime.transcriptPath = lastSeg.transcriptPath;
            }
          }
        }
        this.dirty = false;
      } catch {
        // Corrupt state file starts fresh without crashing host or daemon.
      }
    }

    // Authoritative config lives in config.json; fall back to legacy state.json.config only if config.json is absent.
    if (!this.reloadConfigFromDisk(true) && legacyConfig) {
      this.config = mergeConfig(legacyConfig);
    }
  }

  /**
   * Persists ONLY runtime state (`panes`, `safetyLogOffsets`, `alerts`) to `state.json`.
   * Strictly NEVER writes `config.json` so background daemons cannot overwrite user config changes.
   */
  save(force = false): void {
    if (!this.persist) return;
    if (!this.dirty && !force) return;
    const tmp = `${this.stateFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      mkdirSync(this.pluginDir, { recursive: true });
      const panesObj: PersistedState["panes"] = {};
      for (const [paneId, rt] of this.panes.entries()) {
        panesObj[paneId] = {
          generation: rt.generation,
          segments: rt.segments.slice(-24),
          keepaliveEnabledOverride: rt.keepalive.enabledOverride,
          keepalivePingsInCurrentIdle: rt.keepalive.pingsInCurrentIdle,
          keepaliveIdleSinceMs: rt.keepalive.idleSinceMs,
          keepaliveLastPingAtMs: rt.keepalive.lastPingAtMs,
          keepaliveTotalPings: rt.keepalive.totalPings,
          keepaliveCurrentIntervalSec: rt.keepalive.currentIntervalSec,
          keepaliveDowngradedTo120s: rt.keepalive.downgradedTo120s,
          keepaliveAbortedByCold120s: rt.keepalive.abortedByCold120s,
          keepaliveLastPingCacheHitRate: rt.keepalive.lastPingCacheHitRate,
          keepaliveLastPingStepIndex: rt.keepalive.lastPingStepIndex,
          keepalivePrevPromptTokensBeforePing: rt.keepalive.prevPromptTokensBeforePing,
          keepaliveLastNonKeepaliveStepIndex: rt.keepalive.lastNonKeepaliveStepIndex,
          keepaliveIdleCompactRequestedAtMs: rt.keepalive.idleCompactRequestedAtMs ?? null,
          lastCompactedAtMs: rt.lastCompactedAtMs,
          compactedSessionIds: rt.compactedSessionIds.slice(-MAX_COMPACTED_SESSION_IDS),
          sessionId: rt.sessionId,
          cwd: rt.cwd,
          keepalive: {
            enabled: rt.keepalive.enabledOverride ?? this.config.keepalive.enabled,
            currentIntervalSec: rt.keepalive.currentIntervalSec,
            downgradedTo120s: rt.keepalive.downgradedTo120s,
            abortedByCold120s: rt.keepalive.abortedByCold120s,
            pingsInCurrentIdle: rt.keepalive.pingsInCurrentIdle,
            lastPingAtMs: rt.keepalive.lastPingAtMs,
            inactiveReason: rt.keepalive.inactiveReason ?? null,
          },
          precompute: { phase: rt.precompute.phase, error: rt.precompute.error ?? null },
          compacting: rt.compacting,
          lastError: rt.lastError,
        };
      }
      const safetyOffsetsObj: Record<string, SafetyLogOffsetState> = {};
      // All files touched in one scan share the same updatedAtMs, so break ties by file mtime and then by name
      // (timestamped cli-YYYYMMDD_HHMMSS.log names sort chronologically): the newest logs must survive the trim.
      const sortedOffsets = [...this.safetyLogOffsets.entries()]
        .sort(
          (a, b) =>
            b[1].updatedAtMs - a[1].updatedAtMs ||
            (b[1].mtimeMs ?? 0) - (a[1].mtimeMs ?? 0) ||
            (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0),
        )
        .slice(0, MAX_PERSISTED_SAFETY_LOG_OFFSETS);
      for (const [filePath, entry] of sortedOffsets) {
        safetyOffsetsObj[filePath] = entry;
      }
      const alertsObj: Record<string, SafetyAlert[]> = {};
      for (const [paneId, list] of this.alerts.entries()) {
        if (list.length > 0) alertsObj[paneId] = list.slice(-20);
      }
      const payload: PersistedState = {
        version: 1,
        safetyLogOffsets: safetyOffsetsObj,
        alerts: alertsObj,
        cloudSafety: {
          sirFlashLiteBuckets: toMinuteBuckets(this.cloudSafetyState.sirFlashLiteTimestamps),
          severeInternalRisksTimestamps: this.cloudSafetyState.severeInternalRisksTimestamps.slice(-200),
          lastSirAlertAtMs: this.cloudSafetyState.lastSirAlertAtMs,
          lastSevereRiskAlertAtMs: this.cloudSafetyState.lastSevereRiskAlertAtMs,
          lastSirTriggerAlertAtMs: this.cloudSafetyState.lastSirTriggerAlertAtMs ?? null,
        },
        panes: panesObj,
        daemon: this.daemonHeartbeat,
      };
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
      renameSync(tmp, this.stateFile);
      this.dirty = false;
    } catch {
      try { rmSync(tmp, { force: true }); } catch {}
    }
  }

  /** Called by the daemon after every tick so the statusLine can tell whether Tier 2 is really running. */
  recordDaemonHeartbeat(intervalMs: number, nowMs: number = Date.now()): void {
    this.daemonHeartbeat = { pid: process.pid, heartbeatAtMs: nowMs, intervalMs };
    this.dirty = true;
  }

  clearDaemonHeartbeat(): void {
    this.daemonHeartbeat = null;
    this.dirty = true;
  }

  markDirty(): void {
    this.dirty = true;
  }

  getConfig(): AgyFixpackConfig {
    this.reloadConfigFromDisk();
    return structuredClone(this.config);
  }

  updateConfig(patch: Partial<AgyFixpackConfig>): AgyFixpackConfig {
    this.reloadConfigFromDisk();
    const merged: Partial<AgyFixpackConfig> = {
      ...this.config,
      ...patch,
      summarizer: { ...this.config.summarizer, ...(patch.summarizer ?? {}) },
      keepalive: { ...this.config.keepalive, ...(patch.keepalive ?? {}) },
      statusline: { ...this.config.statusline, ...(patch.statusline ?? {}) },
      autoApproveJudge: { ...this.config.autoApproveJudge, ...(patch.autoApproveJudge ?? {}) },
      stopGuard: { ...this.config.stopGuard, ...(patch.stopGuard ?? {}) },
      autoApproveRules: { ...this.config.autoApproveRules, ...(patch.autoApproveRules ?? {}) },
    };
    this.config = mergeConfig(merged);
    this.saveConfig();
    return this.getConfig();
  }

  ensurePane(paneId: string): AgyFixpackPaneRuntime {
    let rt = this.panes.get(paneId);
    if (!rt) {
      rt = {
        paneId,
        sessionId: null,
        transcriptPath: null,
        cwd: null,
        generation: 1,
        segments: [],
        telemetry: null,
        precompute: { phase: "idle", readyAt: null, computedAtTokens: null, error: null },
        keepalive: {
          enabledOverride: null,
          idleSinceMs: null,
          pingsInCurrentIdle: 0,
          lastPingAtMs: null,
          nextPingAtMs: null,
          lastPingTag: null,
          pendingPingAtMs: null,
          lastNonKeepaliveStepIndex: null,
          totalPings: 0,
          currentIntervalSec: null,
          downgradedTo120s: false,
          abortedByCold120s: false,
          lastPingCacheHitRate: null,
          lastPingStepIndex: null,
          prevPromptTokensBeforePing: null,
        },
        compacting: false,
        lastCompactedAtMs: null,
        lastCompactFailureAtMs: null,
        compactedSessionIds: [],
        lastError: null,
      };
      this.panes.set(paneId, rt);
    }
    return rt;
  }

  getPane(paneId: string): AgyFixpackPaneRuntime | null {
    return this.panes.get(paneId) ?? null;
  }

  listPanes(): AgyFixpackPaneRuntime[] {
    return [...this.panes.values()];
  }

  getAllPanes(): AgyFixpackPaneRuntime[] {
    return this.listPanes();
  }

  /** Prunes closed panes from runtime caches so long-running processes do not grow unbounded. */
  pruneClosedPanes(livePaneIds: ReadonlySet<string>): void {
    let removed = false;
    for (const paneId of [...this.panes.keys()]) {
      if (!livePaneIds.has(paneId)) {
        this.panes.delete(paneId);
        this.precomputed.delete(paneId);
        this.alerts.delete(paneId);
        this.inFlightPrecomputes.delete(paneId);
        this.safetySamples.delete(paneId);
        removed = true;
      }
    }
    if (removed) {
      this.dirty = true;
      this.save();
    }
  }

  /**
   * Registers the live transcript segment for an agy pane.
   * When `/clear` starts a new `conversationId` under the same pane, closes the previous segment,
   * clears stale telemetry/precompute, and appends the new generation.
   * Deduplicates if a previously seen `sessionId` is resumed (`/resume`).
   */
  observePaneSession(paneId: string, sessionId: string, transcriptPath: string, cwd?: string | null): AgyFixpackPaneRuntime {
    const rt = this.ensurePane(paneId);
    // A session this pane already compacted away is closed for good: the binding file keeps pointing at it until
    // the new session's first prompt fires SessionStart, and re-attaching it would revert the generation and
    // /clear the user's fresh session again on the next cooldown.
    if (rt.compactedSessionIds.includes(sessionId)) return rt;
    if (cwd) rt.cwd = cwd;
    const current = rt.segments.at(-1);
    if (!current) {
      rt.segments.push({
        generation: 1,
        sessionId,
        transcriptPath,
        startedAt: new Date().toISOString(),
        endedAt: null,
        summaryText: null,
        tokensBefore: null,
        tokensAfter: null,
        lastStepIndex: null,
      });
      rt.generation = 1;
      rt.sessionId = sessionId;
      rt.transcriptPath = transcriptPath;
      this.dirty = true;
      this.save();
      return rt;
    }

    if (current.sessionId !== sessionId || current.transcriptPath !== transcriptPath) {
      const nowIso = new Date().toISOString();
      if (!current.endedAt) current.endedAt = nowIso;
      if (current.tokensBefore === null && rt.telemetry) {
        current.tokensBefore = rt.telemetry.usedTokens;
        current.lastStepIndex = rt.telemetry.lastStepIndex;
      }

      const existingIdx = rt.segments.findIndex((s) => s.sessionId === sessionId && s.transcriptPath === transcriptPath);
      if (existingIdx >= 0) {
        const [resumed] = rt.segments.splice(existingIdx, 1);
        resumed!.endedAt = null;
        rt.segments.push(resumed!);
        rt.generation = resumed!.generation;
      } else {
        const nextGen = Math.max(...rt.segments.map((s) => s.generation), 0) + 1;
        rt.segments.push({
          generation: nextGen,
          sessionId,
          transcriptPath,
          startedAt: nowIso,
          endedAt: null,
          summaryText: null,
          tokensBefore: null,
          tokensAfter: null,
          lastStepIndex: null,
        });
        rt.generation = nextGen;
      }

      rt.sessionId = sessionId;
      rt.transcriptPath = transcriptPath;
      rt.telemetry = null;
      this.precomputed.delete(paneId);
      rt.precompute = { phase: "idle", readyAt: null, computedAtTokens: null, error: null };
      this.dirty = true;
      this.save();
    }
    return rt;
  }

  /** Records that `/clear` rotated this pane away from `sessionId`; it can never be re-attached afterwards. */
  markSessionCompacted(paneId: string, sessionId: string): void {
    const rt = this.ensurePane(paneId);
    if (!rt.compactedSessionIds.includes(sessionId)) {
      rt.compactedSessionIds.push(sessionId);
      if (rt.compactedSessionIds.length > MAX_COMPACTED_SESSION_IDS) {
        rt.compactedSessionIds = rt.compactedSessionIds.slice(-MAX_COMPACTED_SESSION_IDS);
      }
    }
    const seg = [...rt.segments].reverse().find((s) => s.sessionId === sessionId);
    if (seg && !seg.endedAt) seg.endedAt = new Date().toISOString();
    this.dirty = true;
  }

  /** Session ids bound to (or compacted by) any pane other than `exceptPaneId`. */
  sessionIdsClaimedByOtherPanes(exceptPaneId: string): Set<string> {
    const out = new Set<string>();
    for (const [paneId, rt] of this.panes.entries()) {
      if (paneId === exceptPaneId) continue;
      if (rt.sessionId) out.add(rt.sessionId);
      for (const seg of rt.segments) out.add(seg.sessionId);
      for (const id of rt.compactedSessionIds) out.add(id);
    }
    return out;
  }

  /** Tracks a running compaction so shutdown and `--once` can wait for it to finish. */
  trackCompaction<T>(work: Promise<T>): Promise<T> {
    const tracked: Promise<T> = work.finally(() => {
      this.inFlightCompactions.delete(tracked);
    });
    this.inFlightCompactions.add(tracked);
    return tracked;
  }

  /** Resolves once every tracked compaction settled (or `timeoutMs` elapsed). Returns false on timeout. */
  async drainInFlightCompactions(timeoutMs = 180_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.inFlightCompactions.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        Promise.allSettled([...this.inFlightCompactions]).then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (timedOut) return false;
    }
    return true;
  }

  attachSegmentSummary(
    paneId: string,
    sessionId: string,
    summaryText: string,
    tokensBefore: number | null,
    tokensAfter?: number | null,
  ): void {
    const rt = this.ensurePane(paneId);
    const seg = [...rt.segments].reverse().find((s) => s.sessionId === sessionId) ?? rt.segments.at(-1);
    if (seg) {
      seg.summaryText = summaryText;
      if (tokensBefore !== null) seg.tokensBefore = tokensBefore;
      if (tokensAfter !== undefined) seg.tokensAfter = tokensAfter;
      this.dirty = true;
      this.save();
    }
  }

  updateTelemetry(paneId: string, telemetry: TokenTelemetry): void {
    const rt = this.ensurePane(paneId);
    rt.telemetry = telemetry;
  }

  recordCompaction(paneId: string, atMs: number = Date.now()): void {
    const rt = this.ensurePane(paneId);
    rt.lastCompactedAtMs = atMs;
    this.dirty = true;
    this.save();
  }

  setKeepaliveOverride(paneId: string, enabled: boolean | null): AgyFixpackPaneRuntime {
    const rt = this.ensurePane(paneId);
    rt.keepalive.enabledOverride = enabled;
    if (enabled === false) {
      rt.keepalive.nextPingAtMs = null;
      rt.keepalive.idleSinceMs = null;
    }
    this.dirty = true;
    this.save();
    return rt;
  }

  setPrecompute(paneId: string, patch: Partial<AgyFixpackPaneRuntime["precompute"]>): void {
    const rt = this.ensurePane(paneId);
    rt.precompute = { ...rt.precompute, ...patch };
  }

  getPrecomputed(paneId: string): PrecomputedHandoff | null {
    return this.precomputed.get(paneId) ?? null;
  }

  getPrecomputedHandoff(paneId: string): PrecomputedHandoff | null {
    return this.getPrecomputed(paneId);
  }

  setPrecomputed(paneId: string, handoff: PrecomputedHandoff | null): void {
    const rt = this.ensurePane(paneId);
    if (!handoff) {
      this.precomputed.delete(paneId);
      rt.precompute = { phase: "idle", readyAt: null, computedAtTokens: null, error: null };
      return;
    }
    if (handoff.usedFallback) {
      // A deterministic placeholder is not a summary: never cache it as "ready" (that would block retries and
      // let a later /clear wipe the user's context with it).
      this.precomputed.delete(paneId);
      rt.precompute = {
        phase: "error",
        readyAt: null,
        computedAtTokens: null,
        error: handoff.fallbackError ?? "summarizer unavailable (fallback placeholder discarded)",
        failedAtMs: handoff.computedAt,
      };
      return;
    }
    this.precomputed.set(paneId, handoff);
    rt.precompute = {
      phase: "ready",
      readyAt: handoff.computedAt,
      computedAtTokens: handoff.computedAtTokens,
      error: handoff.fallbackError ?? null,
    };
  }

  setPrecomputedHandoff(paneId: string, handoff: PrecomputedHandoff): void {
    this.setPrecomputed(paneId, handoff);
  }

  clearPrecomputedHandoff(paneId: string): void {
    this.setPrecomputed(paneId, null);
  }

  addAlert(alert: SafetyAlert): void {
    const list = this.alerts.get(alert.paneId) ?? [];
    list.push(alert);
    this.alerts.set(alert.paneId, list.slice(-20));
    this.dirty = true;
    if (this.persist) {
      this.save();
      try {
        mkdirSync(this.pluginDir, { recursive: true });
        const line = JSON.stringify(alert) + "\n";
        if (existsSync(this.alertsLogFile) && statSync(this.alertsLogFile).size > 1_048_576) {
          writeFileSync(this.alertsLogFile, line, "utf8");
        } else {
          appendFileSync(this.alertsLogFile, line, "utf8");
        }
      } catch {
        // non-fatal alert log write
      }
    }
  }

  getAlerts(paneId: string): SafetyAlert[] {
    const paneAlerts = this.alerts.get(paneId) ?? [];
    if (paneId === "__global__") return [...paneAlerts];
    const globalAlerts = this.alerts.get("__global__") ?? [];
    return [...paneAlerts, ...globalAlerts];
  }

  getAllAlerts(): SafetyAlert[] {
    const out: SafetyAlert[] = [];
    for (const list of this.alerts.values()) {
      out.push(...list);
    }
    return out.sort((a, b) => a.detectedAt.localeCompare(b.detectedAt));
  }

  clearAlerts(paneId: string): void {
    this.alerts.delete(paneId);
    this.dirty = true;
    if (this.persist) this.save();
  }
}

export { AgyFixpackState as AgyFixpackStateStore };

const registeredStores = new Map<string, AgyFixpackState>();
let activeStateDir: string | null = null;

export function initAgyFixpackState(stateDir: string): AgyFixpackState {
  const store = new AgyFixpackState(stateDir, { persist: true });
  registeredStores.set(stateDir, store);
  activeStateDir = stateDir;
  return store;
}

export function unregisterAgyFixpackState(stateDir: string, store?: AgyFixpackState): void {
  const existing = registeredStores.get(stateDir);
  if (!existing || (store && existing !== store)) return;
  registeredStores.delete(stateDir);
  if (activeStateDir === stateDir) {
    const remaining = [...registeredStores.keys()];
    activeStateDir = remaining.at(-1) ?? null;
  }
}

export function getAgyFixpackState(stateDir?: string): AgyFixpackState {
  if (stateDir) {
    const existing = registeredStores.get(stateDir);
    if (existing) return existing;
    return new AgyFixpackState(stateDir, { persist: true });
  }
  if (activeStateDir) {
    const active = registeredStores.get(activeStateDir);
    if (active) return active;
  }
  return new AgyFixpackState(defaultAgyFixpackStateDir(), { persist: true });
}

export function isAgyFixpackServerInitialized(): boolean {
  return activeStateDir !== null && registeredStores.has(activeStateDir);
}
