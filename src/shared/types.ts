/**
 * Shared types and defaults for agy-fixpack.
 */

export type AgentStatus = "idle" | "done" | "working" | "blocked" | "unknown" | (string & {});

export interface HerdrPane {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  title?: string | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
  agent?: string | null;
  agent_status: AgentStatus;
}

export interface AgyStore {
  root: string;
  session: string;
  path: string;
  pid: number;
  started: string;
  /** agy's own working directory recorded by the SessionStart hook (null when unknown). */
  cwd?: string | null;
}


export interface AgyFixpackKeepaliveConfig {
  enabled: boolean;
  /**
   * Intervals in seconds after idle starts.
   * Default `[195]` triggers model-aware cadence (Gemini 4 = 195s, Claude = 270s; downgrades to 120s on miss).
   * Explicit custom overrides (e.g. `[270, 870]`) are honored directly.
   */
  intervalsSec: number[];
  /** Maximum warm pings per idle stretch; default 5. */
  maxPingsPerIdle: number;
  /** Minimum context tokens before cache warming has positive ROI; default 120_000. */
  minTokensRoi: number;
  /** Random jitter +/- seconds; default 12. */
  jitterSec: number;
  /**
   * Idle-to-Compact (optional, default false): once maxPingsPerIdle warm pings were spent, or the cache went cold,
   * and the user is still away for one more interval, compact once (in-session summary + /clear) so the user's
   * return does not re-read the whole context.
   */
  compactOnMaxPings: boolean;
}

export type KeepaliveModelFamily = "gemini-4" | "claude" | "unsupported" | "unknown";

export type StatusLinePreset = "compact" | "balanced" | "full";

export interface AgyFixpackStatusLineConfig {
  enabled: boolean;
  preset: StatusLinePreset;
  stackWithDefault: boolean;
  showTps: boolean;
  showDailyStats: boolean;
  showQuota: boolean;
  showTier2Status: boolean;
}

export type AutoApproveJudgeFallback = "ask" | "deny";

export interface AgyFixpackAutoApproveJudgeConfig {
  enabled: boolean;
  /** OpenAI-compatible API base URL (e.g. https://api.openai.com/v1 or http://127.0.0.1:11434/v1). */
  baseUrl: string;
  /** Environment variable holding the bearer API key (optional for local gateways/Ollama). */
  apiKeyEnv: string;
  /** Lightweight fast model ID used for grey-zone permission auditing. */
  model: string;
  /** Optional reasoning_effort hint (e.g. "none" for non-thinking low-latency classification). */
  reasoningEffort: string;
  /** reasoning_effort for the Stage 2 verification pass; default "low". */
  stage2ReasoningEffort: string;
  /** L3 fallback when the enabled L2 judge escalates / times out / errors: "ask" (prompt user) or "deny" (strict unattended).
   * With the judge disabled, grey-zone calls always defer to agy's native permission policy. */
  fallback: AutoApproveJudgeFallback;
  /** Per-request network timeout in ms; default 8_000. */
  timeoutMs: number;
  /** Session-scoped cache TTL for approved low-risk grey-zone verdicts (seconds); default 600. */
  cacheTtlSec: number;
}

export interface AgyFixpackStopGuardConfig {
  /**
   * Verification command run when agy tries to stop with uncommitted changes.
   * "auto" (default) detects the project's test command (package.json test script, pytest, cargo, go, make test);
   * "" disables the gate; any other string is run as-is in the agent's cwd.
   */
  verifyCmd: string;
  /**
   * How long the verification command may run (10–600 s, default 110). A run that times out does not block the stop:
   * a slow suite is not a failing one. The Stop hook's own timeout is set 15 s above this at install.
   */
  timeoutSec: number;
}

/** User-global command prefix rules for the PreToolUse gate (never read from repositories). */
export interface AgyFixpackAutoApproveRules {
  /** Token-exact command prefixes auto-approved at L1 (e.g. "hc ls", "loom status"). L0 still applies first. */
  allowCommandPrefixes: string[];
  /** Token-exact command prefixes always escalated to L2/native, overriding allowCommandPrefixes and L1. */
  excludeCommandPrefixes: string[];
}

export interface AgyFixpackConfig {
  /** Token count at which agy compacts (30k-450k), handed to agy as AGY_CLI_AUTO_COMPACT_OVERRIDE; default 400_000. */
  contextCap: number;
  /** Hand agy the contextCap threshold; when false agy compacts at its own default. Default true. */
  autoCompact: boolean;
  /** Wait after a failed Idle-to-Compact before trying again (ms); default 90_000. */
  compactCooldownMs: number;
  keepalive: AgyFixpackKeepaliveConfig;
  statusline: AgyFixpackStatusLineConfig;
  autoApproveJudge: AgyFixpackAutoApproveJudgeConfig;
  autoApproveRules: AgyFixpackAutoApproveRules;
  stopGuard: AgyFixpackStopGuardConfig;
  outputFilter: AgyFixpackOutputFilterConfig;
}

export interface AgyFixpackOutputFilterConfig {
  /**
   * Also route build/test/install/lint commands (npm test, cargo build, pytest, make, eslint, ...) through the output
   * filter. Off by default: a filtered command runs outside agy's terminal sandbox with the user's full permissions,
   * and these commands run code from the repository.
   */
  wrapBuildCommands: boolean;
}

export interface PaneSegment {
  generation: number;
  sessionId: string;
  transcriptPath: string;
  startedAt: string;
  endedAt: string | null;
  summaryText: string | null;
  tokensBefore: number | null;
  tokensAfter: number | null;
  /** Highest step_index recorded in this segment when archived. */
  lastStepIndex: number | null;
}

export interface KeepalivePaneState {
  enabledOverride: boolean | null;
  idleSinceMs: number | null;
  pingsInCurrentIdle: number;
  lastPingAtMs: number | null;
  nextPingAtMs: number | null;
  lastPingTag: string | null;
  pendingPingAtMs: number | null;
  lastNonKeepaliveStepIndex: number | null;
  totalPings: number;
  currentIntervalSec: number | null;
  downgradedTo120s: boolean;
  abortedByCold120s: boolean;
  lastPingCacheHitRate: number | null;
  lastPingStepIndex: number | null;
  prevPromptTokensBeforePing: number | null;
  /** Why keepalive is not scheduling pings right now (surfaced in the statusLine), null when active. */
  inactiveReason?: "disabled" | "model" | "min-tokens" | "max-pings" | "cold" | "busy" | "compacted" | null;
  /** Set when Idle-to-Compact fired in the current idle stretch (at most once per stretch). */
  idleCompactRequestedAtMs?: number | null;
}

export interface TokenTelemetry {
  usedTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheHitRate: number | null;
  stepCount: number;
  lastStepIndex: number;
  model: string | null;
  lastPlannerCreatedAtMs: number | null;
  /**
   * The newest step is a CHECKPOINT with no model reply after it. The usage then is the compaction call's (the size
   * before compacting), nothing new is there to compact, and the new prefix is not cached by anything yet.
   */
  compactedSinceReply?: boolean;
  source: "usage" | "estimated";
  updatedAtMs: number;
}

export interface SafetyAlert {
  id: string;
  paneId: string;
  kind: "rate_limit_spike" | "silent_burn" | "loop_detected" | "sir_flash_lite_cliff" | "sir_flash_lite_triggered" | "severe_internal_risks";
  severity: "warn" | "critical";
  message: string;
  detectedAt: string;
}

export interface AgyFixpackPaneRuntime {
  paneId: string;
  sessionId: string | null;
  transcriptPath: string | null;
  cwd: string | null;
  generation: number;
  segments: PaneSegment[];
  telemetry: TokenTelemetry | null;
  keepalive: KeepalivePaneState;
  compacting: boolean;
  lastCompactedAtMs: number | null;
  /** When the last automatic compaction attempt failed after doing real work; drives retry backoff. */
  lastCompactFailureAtMs?: number | null;
  /**
   * Sessions this pane already rotated away from via `/clear`. A stale binding (SessionStart only fires with the
   * next prompt) or a restart must never re-attach one of these capped transcripts.
   */
  compactedSessionIds: string[];
  lastError: string | null;
}

export interface AgyFixpackPaneStatus {
  paneId: string;
  agent: string | null;
  eligible: boolean;
  generation: number;
  segmentCount: number;
  contextCap: number;
  telemetry: TokenTelemetry | null;
  keepalive: {
    effectiveEnabled: boolean;
    enabledOverride: boolean | null;
    pingsInCurrentIdle: number;
    maxPingsPerIdle: number;
    nextPingAtMs: number | null;
    lastPingAtMs: number | null;
    totalPings: number;
    roiEligible: boolean;
    currentIntervalSec: number | null;
    downgradedTo120s: boolean;
    abortedByCold120s: boolean;
    lastPingCacheHitRate: number | null;
    estimatedPingCostTokens: number | null;
    modelFamily: KeepaliveModelFamily;
  };
  compacting: boolean;
  lastCompactedAtMs: number | null;
  lastError: string | null;
  hooks: HookInstallStatus;
  alerts: SafetyAlert[];
}

export interface HookInstallStatus {
  hooksFilePath: string;
  installed: boolean;
  sessionStartInstalled: boolean;
  compactRestoreInstalled: boolean;
  autoApproveInstalled: boolean;
  outputFilterInstalled: boolean;
  stopGuardInstalled: boolean;
  installedKeys: string[];
}

export type ModuleBChoice = "none" | "builtin-output-cap";
export type ModuleDChoice = "unchanged" | "smart-pretooluse-gate" | "herdr-skip-perms-blacklist";
export type RulesTargetChoice = "global-rule" | "project-rule" | "fenced-agents-md";

export interface ModuleSelections {
  moduleA: {
    contextCompaction400k: boolean;
    keepaliveCacheWarm: boolean;
  };
  moduleB: ModuleBChoice;
  moduleC: {
    target: RulesTargetChoice;
    fastIo: boolean;
    unattendedDiscipline: boolean;
    narrateProgress?: boolean;
  };
  moduleD: ModuleDChoice;
  moduleE: {
    stopTestGate: boolean;
    safetyMonitor: boolean;
  };
  statusline?: {
    enabled: boolean;
    preset: StatusLinePreset;
    stackWithDefault: boolean;
  };
  agyShim?: boolean;
}

export interface InstalledManifest {
  schemaVersion: 1;
  pluginVersion: string;
  installedAt: string;
  updatedAt: string;
  preset: "minimal" | "unattended" | "custom";
  selections: ModuleSelections;
  hooksFilePath: string;
  installedHookKeys: string[];
  rulesFilePath: string | null;
  rulesMode: RulesTargetChoice | null;
  rulesChecksum: string | null;
  rulesCreatedFile?: boolean;
  statusLineInstalled?: boolean;
  statusLineBackup?: unknown;
  statusLineHadPrevious?: boolean;
  shimDir?: string | null;
  externalIntegrations: string[];
}

export interface FsTreeEntry {
  name: string;
  path: string;
  relativePath: string;
  kind: "dir" | "file";
  size: number | null;
  gitStatus: string | null;
}

export interface FsSearchMatch {
  path: string;
  relativePath: string;
  line: number;
  column: number;
  text: string;
}

export interface FsSearchFileGroup {
  path: string;
  relativePath: string;
  matches: FsSearchMatch[];
}

export interface FsGitChange {
  path: string;
  relativePath: string;
  status: "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked" | "unmerged" | "type_changed";
  code: string;
  oldPath: string | null;
  staged: boolean;
}

export const KEEPALIVE_MARKER_PREFIX = "[AGY_FIXPACK_KEEPALIVE:";
export const COMPACT_SUMMARIZE_MARKER_PREFIX = "[AGY_FIXPACK_COMPACT_SUMMARIZE:";
export const LEGACY_KEEPALIVE_MARKER_PREFIX = "[AGY_NEXT_KEEPALIVE:";
export const LEGACY_COMPACT_SUMMARIZE_MARKER_PREFIX = "[AGY_NEXT_COMPACT_SUMMARIZE:";

/** 30k floor lets the compaction relay be verified cheaply on a small window; quality is tuned at 400k. */
export const CONTEXT_CAP_MIN_TOKENS = 30_000;
export const CONTEXT_CAP_MAX_TOKENS = 450_000;
export const CONTEXT_CAP_DEFAULT_TOKENS = 400_000;

export function clampContextCap(tokens: number): number {
  if (!Number.isFinite(tokens)) return CONTEXT_CAP_DEFAULT_TOKENS;
  return Math.max(CONTEXT_CAP_MIN_TOKENS, Math.min(CONTEXT_CAP_MAX_TOKENS, Math.round(tokens)));
}

export const KEEPALIVE_GEMINI4_DEFAULT_SEC = 195;
export const KEEPALIVE_CLAUDE_DEFAULT_SEC = 270;
export const KEEPALIVE_DOWNGRADE_SEC = 120;
export const KEEPALIVE_GEMINI4_TAIL_COST_TOKENS = 2_050;

export const DEFAULT_STATUSLINE_CONFIG: AgyFixpackStatusLineConfig = {
  enabled: true,
  preset: "balanced",
  stackWithDefault: false,
  showTps: true,
  showDailyStats: true,
  showQuota: true,
  showTier2Status: true,
};

export const DEFAULT_AUTO_APPROVE_JUDGE_CONFIG: AgyFixpackAutoApproveJudgeConfig = {
  enabled: false,
  baseUrl: "",
  apiKeyEnv: "OPENAI_API_KEY",
  model: "gpt-4o-mini",
  reasoningEffort: "none",
  stage2ReasoningEffort: "low",
  fallback: "ask",
  timeoutMs: 8_000,
  cacheTtlSec: 600,
};

export const DEFAULT_AUTO_APPROVE_RULES: AgyFixpackAutoApproveRules = {
  allowCommandPrefixes: [],
  excludeCommandPrefixes: [],
};

export const DEFAULT_AGY_FIXPACK_CONFIG: AgyFixpackConfig = {
  contextCap: CONTEXT_CAP_DEFAULT_TOKENS,
  autoCompact: true,
  compactCooldownMs: 90_000,
  keepalive: {
    enabled: false,
    intervalsSec: [KEEPALIVE_GEMINI4_DEFAULT_SEC],
    maxPingsPerIdle: 5,
    minTokensRoi: 120_000,
    jitterSec: 12,
    compactOnMaxPings: false,
  },
  statusline: { ...DEFAULT_STATUSLINE_CONFIG },
  autoApproveJudge: { ...DEFAULT_AUTO_APPROVE_JUDGE_CONFIG },
  autoApproveRules: { allowCommandPrefixes: [], excludeCommandPrefixes: [] },
  stopGuard: { verifyCmd: "auto", timeoutSec: 110 },
  outputFilter: { wrapBuildCommands: false },
};

export const DEFAULT_MODULE_SELECTIONS: ModuleSelections = {
  moduleA: {
    contextCompaction400k: true,
    keepaliveCacheWarm: false,
  },
  moduleB: "builtin-output-cap",
  moduleC: {
    target: "global-rule",
    fastIo: true,
    unattendedDiscipline: true,
    narrateProgress: true,
  },
  moduleD: "smart-pretooluse-gate",
  moduleE: {
    stopTestGate: false,
    safetyMonitor: true,
  },
  statusline: {
    enabled: true,
    preset: "balanced",
    stackWithDefault: false,
  },
  agyShim: false,
};

export function isKeepaliveMarkerText(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith(KEEPALIVE_MARKER_PREFIX) || t.startsWith(LEGACY_KEEPALIVE_MARKER_PREFIX);
}

export function isCompactSummarizeMarkerText(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith(COMPACT_SUMMARIZE_MARKER_PREFIX) || t.startsWith(LEGACY_COMPACT_SUMMARIZE_MARKER_PREFIX);
}
