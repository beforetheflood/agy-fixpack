import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  CONTEXT_CAP_MAX_TOKENS,
  CONTEXT_CAP_MIN_TOKENS,
  DEFAULT_MODULE_SELECTIONS,
  DEFAULT_STATUSLINE_CONFIG,
  type AgyFixpackConfig,
  type HookInstallStatus,
  type InstalledManifest,
  type ModuleBChoice,
  type ModuleDChoice,
  type ModuleSelections,
  type RulesTargetChoice,
  type StatusLinePreset,
} from "../shared/types.ts";
import {
  agyHooksFilePath,
  agySettingsFilePath,
  clearAllRawBackups,
  clearSettingsRawBackup,
  getCurrentStatusLineEntry,
  getHookInstallStatus,
  getStatusLineInstallStatus,
  installAgyFixpackHooks,
  installAgyFixpackStatusLine,
  readJsonObjectFile,
  syncOutputFilterPermission,
  uninstallAgyFixpackHooks,
  uninstallAgyFixpackStatusLine,
} from "../core/agy-binding.ts";
import { getAgyShimStatus, installAgyShim, uninstallAgyShim } from "../core/shim-manager.ts";
import { daemonEnv, defaultEnsureBackgroundDaemon } from "../core/agy-wrapper.ts";
import { getAgyFixpackState, resolveAgyFixpackPluginDir, type AgyFixpackState } from "../core/state.ts";
import {
  commandLineLooksLikeDaemon,
  DAEMON_PID_TAG,
  daemonPidFilePath,
  daemonStopFilePath,
  parseDaemonPidFile,
  readProcessCommandLine,
} from "../core/daemon-pid.ts";
import { checksumText, removeFencedBlock, renderManagedRulesContent, upsertFencedBlock } from "./rules-templates.ts";

const VALID_MODULE_B = new Set<ModuleBChoice>(["none", "builtin-output-cap"]);
const VALID_MODULE_D = new Set<ModuleDChoice>(["unchanged", "smart-pretooluse-gate", "herdr-skip-perms-blacklist"]);
const VALID_RULES_TARGETS = new Set<RulesTargetChoice>(["global-rule", "project-rule", "fenced-agents-md"]);
const VALID_STATUSLINE_PRESETS = new Set<StatusLinePreset>(["compact", "balanced", "full"]);
/** `feature config compaction` keys of removed compaction designs; rejected with a clear message. */
const REMOVED_COMPACTION_KEYS = new Set([
  "strategy",
  "summaryTimeoutMs",
  "rawUserTailTokens",
  "summarizerMode",
  "summarizerModel",
  "summarizerApiBaseUrl",
  "summarizerApiModel",
  "summarizerApiKeyEnv",
  "apiBaseUrl",
  "apiModel",
  "apiKeyEnv",
  "agyModel",
  "precomputeLead",
]);

export const TIER1_FEATURE_IDS = [
  "statusline",
  "output-filter",
  "auto-approve",
  "rules",
  "stop-guard",
  "session-binding",
] as const;

export const TIER2_FEATURE_IDS = [
  "agy-shim",
  "compaction",
  "keepalive",
  "safety-monitor",
] as const;

export const FEATURE_IDS = [...TIER1_FEATURE_IDS, ...TIER2_FEATURE_IDS] as const;

export type FeatureId = (typeof FEATURE_IDS)[number];

export interface ExtendedManifest extends InstalledManifest {
  sessionBindingEnabled?: boolean;
  outputCapBytes?: number;
  /** agy config files that did not exist before the first install (removed again on uninstall if left empty). */
  createdFiles?: string[];
}

export const PRESET_SELECTIONS: Record<"minimal" | "unattended", ModuleSelections> = {
  minimal: {
    moduleA: {
      contextCompaction400k: true,
      keepaliveCacheWarm: false,
    },
    moduleB: "none",
    moduleC: {
      target: "global-rule",
      fastIo: true,
      unattendedDiscipline: false,
      narrateProgress: false,
    },
    moduleD: "unchanged",
    moduleE: {
      stopTestGate: false,
      safetyMonitor: false,
    },
    statusline: {
      enabled: true,
      preset: "compact",
      stackWithDefault: false,
    },
    agyShim: false,
  },
  unattended: {
    moduleA: {
      contextCompaction400k: true,
      keepaliveCacheWarm: true,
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
  },
};

export function manifestFilePath(stateDir?: string): string {
  const root = stateDir ?? getAgyFixpackState().stateDir;
  return join(resolveAgyFixpackPluginDir(root), "installed-manifest.json");
}

function legacyManifestFilePath(stateDir?: string): string {
  const root = stateDir ?? getAgyFixpackState().stateDir;
  return join(root, "agy-next", "installed-manifest.json");
}

export function validateModuleSelections(selections: unknown): string[] {
  const errors: string[] = [];
  if (!selections || typeof selections !== "object") {
    return ["selections must be an object."];
  }
  const s = selections as Partial<ModuleSelections>;
  if (!s.moduleA || typeof s.moduleA !== "object") {
    errors.push("moduleA is required.");
  } else {
    for (const k of ["contextCompaction400k", "keepaliveCacheWarm"] as const) {
      if (typeof s.moduleA[k] !== "boolean") errors.push(`moduleA.${k} must be a boolean.`);
    }
    // `summarizerMode` / `summarizerModel` from older manifests belong to removed summarizer options; they are
    // ignored rather than rejected so existing installs keep validating.
  }
  if (!VALID_MODULE_B.has(s.moduleB as ModuleBChoice)) {
    errors.push(`Invalid Module B choice '${String(s.moduleB)}'. Module B is mutually exclusive single-select.`);
  }
  if (!s.moduleC || typeof s.moduleC !== "object") {
    errors.push("moduleC is required.");
  } else {
    if (!VALID_RULES_TARGETS.has(s.moduleC.target)) {
      errors.push(`Invalid moduleC.target '${String(s.moduleC.target)}'.`);
    }
    for (const k of ["fastIo", "unattendedDiscipline"] as const) {
      if (typeof s.moduleC[k] !== "boolean") errors.push(`moduleC.${k} must be a boolean.`);
    }
    if (s.moduleC.narrateProgress !== undefined && typeof s.moduleC.narrateProgress !== "boolean") {
      errors.push("moduleC.narrateProgress must be a boolean.");
    }
  }
  if (!VALID_MODULE_D.has(s.moduleD as ModuleDChoice)) {
    errors.push(`Invalid Module D choice '${String(s.moduleD)}'. Module D is mutually exclusive single-select.`);
  }
  if (!s.moduleE || typeof s.moduleE !== "object") {
    errors.push("moduleE is required.");
  } else {
    for (const k of ["stopTestGate", "safetyMonitor"] as const) {
      if (typeof s.moduleE[k] !== "boolean") errors.push(`moduleE.${k} must be a boolean.`);
    }
  }
  if (s.statusline !== undefined) {
    if (!s.statusline || typeof s.statusline !== "object") {
      errors.push("statusline must be an object.");
    } else {
      if (typeof s.statusline.enabled !== "boolean") errors.push("statusline.enabled must be a boolean.");
      if (!VALID_STATUSLINE_PRESETS.has(s.statusline.preset)) {
        errors.push(`Invalid statusline.preset '${String(s.statusline.preset)}'.`);
      }
      if (typeof s.statusline.stackWithDefault !== "boolean") errors.push("statusline.stackWithDefault must be a boolean.");
    }
  }
  if (s.agyShim !== undefined && typeof s.agyShim !== "boolean") {
    errors.push("agyShim must be a boolean.");
  }
  return errors;
}

export function readInstalledManifest(stateDir?: string): ExtendedManifest | null {
  const file = manifestFilePath(stateDir);
  if (existsSync(file)) {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as ExtendedManifest;
    } catch {
      return null;
    }
  }
  const legacyFile = legacyManifestFilePath(stateDir);
  if (existsSync(legacyFile)) {
    try {
      return JSON.parse(readFileSync(legacyFile, "utf8")) as ExtendedManifest;
    } catch {
      return null;
    }
  }
  return null;
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, filePath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function resolveRulesPath(
  target: ModuleSelections["moduleC"]["target"],
  home: string,
  projectDir?: string,
): string {
  if (target === "project-rule") {
    return join(projectDir || process.cwd(), ".agents", "rules", "agy-fixpack.md");
  }
  if (target === "fenced-agents-md") {
    return join(projectDir || process.cwd(), "AGENTS.md");
  }
  return join(home, ".gemini", "config", "rules", "agy-fixpack.md");
}

function cleanupLegacyRuleFiles(home: string, projectDir?: string): void {
  const candidates = [
    join(home, ".gemini", "config", "rules", "agy-next.md"),
    ...(projectDir ? [join(projectDir, ".agents", "rules", "agy-next.md")] : []),
  ];
  for (const file of candidates) {
    if (existsSync(file)) {
      try { rmSync(file, { force: true }); } catch {}
    }
  }
}

function cleanupManagedRules(filePath: string, mode: RulesTargetChoice, createdFile = false): void {
  if (!existsSync(filePath)) return;
  if (mode === "fenced-agents-md") {
    const existing = readFileSync(filePath, "utf8");
    const cleaned = removeFencedBlock(existing);
    if (cleaned !== existing) {
      if (createdFile && cleaned.trim() === "") {
        rmSync(filePath, { force: true });
      } else {
        writeAtomic(filePath, cleaned);
      }
    }
    return;
  }
  try {
    rmSync(filePath, { force: true });
  } catch {
    // ignore
  }
}

export interface ApplyModulesOptions {
  selections: ModuleSelections;
  preset?: "minimal" | "unattended" | "custom";
  home?: string;
  stateDir?: string;
  projectDir?: string;
  store?: AgyFixpackState;
  sessionBinding?: boolean;
  outputCapBytes?: number;
  shimDir?: string;
  configPatch?: Partial<AgyFixpackConfig>;
  /**
   * Restart a running daemon after a successful install so it runs the current code (default true). Config-only
   * changes pass false: the daemon re-reads config.json every tick.
   */
  restartDaemon?: boolean;
  /** Test seam for the daemon restart. */
  restartDaemonImpl?: (stateDir: string) => RestartDaemonResult;
}

export interface ApplyModulesResult {
  ok: boolean;
  errors: string[];
  manifest: ExtendedManifest | null;
  externalHints: string[];
  /** Set when a running daemon was found after the install. */
  daemonRestart?: RestartDaemonResult;
}

function resolveEffectiveStateDir(opts: {
  home?: string;
  stateDir?: string;
  store?: AgyFixpackState;
}): { home: string; store: AgyFixpackState; stateDir: string } {
  const home = opts.home ?? homedir();
  const explicitStateDir =
    opts.stateDir ??
    opts.store?.stateDir ??
    (opts.home ? join(opts.home, ".local", "state", "agy-fixpack") : undefined);
  const store = opts.store ?? getAgyFixpackState(explicitStateDir);
  const stateDir = explicitStateDir ?? store.stateDir;
  return { home, store, stateDir };
}

/**
 * The Windows user PATH (HKCU) belongs to the real account: an install into a custom --home (isolated test runs)
 * must never edit it.
 */
export function shouldManageWindowsUserPath(home: string, realHome: string = homedir(), platform: NodeJS.Platform = process.platform): boolean {
  const norm = (p: string) => {
    const r = resolve(p).replace(/[\\/]+$/, "");
    return platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(home) === norm(realHome);
}

function preflightJsonObjectFile(filePath: string): string | null {
  try {
    readJsonObjectFile(filePath);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Mirrors the checks syncOutputFilterPermission performs on settings.json. */
function preflightSettingsPermissionsShape(filePath: string): string | null {
  try {
    const settings = readJsonObjectFile(filePath);
    const perms = settings["permissions"];
    if (perms === undefined) return null;
    if (typeof perms !== "object" || perms === null || Array.isArray(perms)) {
      return `Refusing to modify ${filePath}: "permissions" must be a JSON object.`;
    }
    const allow = (perms as Record<string, unknown>)["allow"];
    if (allow !== undefined && !Array.isArray(allow)) {
      return `Refusing to modify ${filePath}: "permissions.allow" must be an array.`;
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** A managed fence without its end marker in AGENTS.md would make the rules step throw mid-install. */
function preflightFencedRulesTarget(selections: ModuleSelections, home: string, projectDir?: string): string | null {
  if (selections.moduleC.target !== "fenced-agents-md") return null;
  const body = renderManagedRulesContent(selections.moduleC);
  if (!body.trim()) return null;
  const filePath = resolveRulesPath("fenced-agents-md", home, projectDir);
  if (!existsSync(filePath)) return null;
  try {
    upsertFencedBlock(readFileSync(filePath, "utf8"), body);
    return null;
  } catch (err) {
    return `${filePath}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function stripStatusline(sel: ModuleSelections): unknown {
  const copy = JSON.parse(JSON.stringify(sel)) as Record<string, unknown>;
  delete copy["statusline"];
  return copy;
}

export function applyModuleSelections(opts: ApplyModulesOptions): ApplyModulesResult {
  const errors = validateModuleSelections(opts.selections);
  if (errors.length > 0) {
    return { ok: false, errors, manifest: null, externalHints: [] };
  }

  const { home, store, stateDir } = resolveEffectiveStateDir(opts);

  // Preflight: validate BOTH hooks.json and settings.json with the exact same parser
  // before mutating any file on disk so corrupt JSON never leaves half-installed state behind.
  const preflightErrors = [
    preflightJsonObjectFile(agyHooksFilePath(home)),
    preflightJsonObjectFile(agySettingsFilePath(home)),
  ].filter((e): e is string => e !== null);
  if (preflightErrors.length > 0) {
    return { ok: false, errors: preflightErrors, manifest: null, externalHints: [] };
  }
  // Shape checks that later steps would only hit after hooks.json was already rewritten.
  const shapeErrors = [
    preflightSettingsPermissionsShape(agySettingsFilePath(home)),
    preflightFencedRulesTarget(normalizeModuleSelections(opts.selections), home, opts.projectDir),
  ].filter((e): e is string => e !== null);
  if (shapeErrors.length > 0) {
    return { ok: false, errors: shapeErrors, manifest: null, externalHints: [] };
  }

  try {
    const prev = readInstalledManifest(stateDir);
    // Remember which agy files did not exist before our FIRST install so uninstall can remove them again
    // instead of leaving an empty `{}` behind.
    const createdFiles = prev
      ? ((prev as ExtendedManifest).createdFiles ?? [])
      : [agyHooksFilePath(home), agySettingsFilePath(home)].filter((f) => !existsSync(f));
    const baseCfg = store.getConfig();
    const cfgPatch = opts.configPatch ?? {};
    const currentCfg: AgyFixpackConfig = {
      ...baseCfg,
      ...cfgPatch,
      keepalive: { ...baseCfg.keepalive, ...(cfgPatch.keepalive ?? {}) },
      statusline: { ...baseCfg.statusline, ...(cfgPatch.statusline ?? {}) },
      autoApproveJudge: { ...baseCfg.autoApproveJudge, ...(cfgPatch.autoApproveJudge ?? {}) },
      autoApproveRules: { ...baseCfg.autoApproveRules, ...(cfgPatch.autoApproveRules ?? {}) },
      stopGuard: { ...baseCfg.stopGuard, ...(cfgPatch.stopGuard ?? {}) },
      outputFilter: { ...baseCfg.outputFilter, ...(cfgPatch.outputFilter ?? {}) },
    };

    const sessionBinding = opts.sessionBinding ?? prev?.sessionBindingEnabled ?? true;
    const outputCapBytes = opts.outputCapBytes ?? prev?.outputCapBytes ?? 7900;
    const normalizedSelections = normalizeModuleSelections(opts.selections);

    // 1. Install hooks
    const hookStatus = installAgyFixpackHooks({
      home,
      stateDir,
      sessionStart: sessionBinding,
      compactRestore: normalizedSelections.moduleA.contextCompaction400k,
      moduleB: normalizedSelections.moduleB,
      outputCapBytes,
      wrapBuildCommands: currentCfg.outputFilter.wrapBuildCommands === true,
      moduleD: normalizedSelections.moduleD,
      llmJudgeEnabled: currentCfg.autoApproveJudge.enabled,
      llmJudgeTimeoutMs: currentCfg.autoApproveJudge.timeoutMs,
      stopGuard: normalizedSelections.moduleE.stopTestGate,
      stopGuardTimeoutSec: currentCfg.stopGuard.timeoutSec,
    });

    // 2. Write new Module C rules
    const rulesBody = renderManagedRulesContent(normalizedSelections.moduleC);
    let rulesFilePath: string | null = null;
    let rulesMode: RulesTargetChoice | null = null;
    let rulesChecksum: string | null = null;
    let rulesCreatedFile = false;

    if (rulesBody.trim().length > 0) {
      rulesMode = normalizedSelections.moduleC.target;
      rulesFilePath = resolveRulesPath(rulesMode, home, opts.projectDir);
      const existedBefore = existsSync(rulesFilePath);
      if (rulesMode === "fenced-agents-md") {
        const existing = existedBefore ? readFileSync(rulesFilePath, "utf8") : "";
        const merged = upsertFencedBlock(existing, rulesBody);
        writeAtomic(rulesFilePath, merged);
        rulesCreatedFile = !existedBefore || (prev?.rulesFilePath === rulesFilePath && prev.rulesCreatedFile === true);
      } else {
        writeAtomic(rulesFilePath, rulesBody);
        rulesCreatedFile = true;
      }
      rulesChecksum = checksumText(rulesBody);
    }

    // 3. Clean up previous rules target and any legacy agy-next rules files AFTER new hooks & rules succeeded
    if (prev?.rulesFilePath && prev.rulesMode && prev.rulesFilePath !== rulesFilePath) {
      cleanupManagedRules(prev.rulesFilePath, prev.rulesMode, prev.rulesCreatedFile === true);
    } else if (prev?.rulesFilePath && prev.rulesMode && rulesFilePath === null) {
      cleanupManagedRules(prev.rulesFilePath, prev.rulesMode, prev.rulesCreatedFile === true);
    }
    cleanupLegacyRuleFiles(home, opts.projectDir);

    // 4. Sync official Antigravity CLI statusLine in settings.json (never touches verbosity / showThinking!)
    const slSel = normalizedSelections.statusline ?? {
      enabled: currentCfg.statusline.enabled,
      preset: currentCfg.statusline.preset,
      stackWithDefault: currentCfg.statusline.stackWithDefault,
    };
    let statusLineInstalled = false;
    let statusLineHadPrevious = prev?.statusLineHadPrevious;
    let statusLineBackup = prev?.statusLineBackup;
    let effectiveStatusLineEnabled = slSel.enabled;
    const externalHints: string[] = [];

    const curSl = getCurrentStatusLineEntry(home);
    const userTookOverStatusLine = prev?.statusLineInstalled === true && curSl.exists && !curSl.managed;

    if (userTookOverStatusLine) {
      // User replaced our managed statusLine with their own custom command after installation:
      // preserve their custom statusLine, relinquish management, and clear stale backup.
      statusLineInstalled = false;
      statusLineHadPrevious = false;
      statusLineBackup = undefined;
      effectiveStatusLineEnabled = false;
      normalizedSelections.statusline = { ...slSel, enabled: false };
      clearSettingsRawBackup(stateDir);
      externalHints.push(
        "Detected user-customized statusLine in settings.json; skipped overwriting it and cleared old pre-install backup.",
      );
    } else if (slSel.enabled) {
      const slRes = installAgyFixpackStatusLine({
        home,
        stateDir,
        stackWithDefault: slSel.stackWithDefault,
      });
      statusLineInstalled = slRes.status.installed;
      if (!prev?.statusLineInstalled) {
        statusLineHadPrevious = slRes.hadPrevious;
        statusLineBackup = slRes.previousValue;
      }
    } else if (prev?.statusLineInstalled || getStatusLineInstallStatus(home).installed) {
      uninstallAgyFixpackStatusLine({
        home,
        stateDir,
        hadPrevious: prev?.statusLineHadPrevious,
        previousValue: prev?.statusLineBackup,
      });
      statusLineInstalled = false;
      statusLineHadPrevious = false;
      statusLineBackup = undefined;
    }

    // 4b. Sandbox permission for the output-filter wrapper (see agy-binding.ts for the real-agy rationale). Runs after
    // the statusLine step so settings.json key order stays stable across feature uninstall/install.
    syncOutputFilterPermission({ home, stateDir, enabled: normalizedSelections.moduleB === "builtin-output-cap" });

    // 5. Sync optional Tier-2 agy PATH shim
    let shimDir: string | null = prev?.shimDir ?? null;
    if (normalizedSelections.agyShim === true) {
      const shimRes = installAgyShim({ home, shimDir: opts.shimDir ?? prev?.shimDir ?? undefined, manageWindowsPath: shouldManageWindowsUserPath(home) });
      shimDir = shimRes.shimDir;
    } else if (prev?.selections?.agyShim || getAgyShimStatus({ home, shimDir: opts.shimDir ?? prev?.shimDir ?? undefined }).installed) {
      uninstallAgyShim({ home, shimDir: opts.shimDir ?? prev?.shimDir ?? undefined, manageWindowsPath: shouldManageWindowsUserPath(home) });
      shimDir = null;
    }

    // 6. Sync runtime config (ONLY after hooks, rules, statusLine, and shim all succeeded!)
    store.updateConfig({
      ...cfgPatch,
      autoCompact: normalizedSelections.moduleA.contextCompaction400k,
      keepalive: {
        ...currentCfg.keepalive,
        enabled: normalizedSelections.moduleA.keepaliveCacheWarm,
      },
      statusline: {
        ...currentCfg.statusline,
        enabled: effectiveStatusLineEnabled,
        preset: slSel.preset,
        stackWithDefault: slSel.stackWithDefault,
      },
    });

    const externalIntegrations: string[] = [];
    if (normalizedSelections.moduleD === "herdr-skip-perms-blacklist") {
      externalHints.push("Launch agy with `--dangerously-skip-permissions`; L0 catastrophic sensitive-path/destructive-command blacklist PreToolUse hook is active.");
    }

    const nowIso = new Date().toISOString();
    const manifest: ExtendedManifest = {
      schemaVersion: 1,
      pluginVersion: "1.0.0",
      installedAt: prev?.installedAt ?? nowIso,
      updatedAt: nowIso,
      preset:
        opts.preset && opts.preset !== "custom"
          ? opts.preset
          : (["unattended", "minimal"] as const).find(
              (p) => JSON.stringify(stripStatusline(normalizedSelections)) === JSON.stringify(stripStatusline(normalizeModuleSelections(PRESET_SELECTIONS[p]))),
            ) ?? "custom",
      selections: normalizedSelections,
      hooksFilePath: hookStatus.hooksFilePath,
      installedHookKeys: hookStatus.installedKeys,
      rulesFilePath,
      rulesMode,
      rulesChecksum,
      rulesCreatedFile,
      statusLineInstalled,
      statusLineHadPrevious,
      statusLineBackup,
      shimDir,
      externalIntegrations,
      sessionBindingEnabled: sessionBinding,
      outputCapBytes,
      createdFiles,
    };

    writeAtomic(manifestFilePath(stateDir), JSON.stringify(manifest, null, 2) + "\n");
    const legacyMPath = legacyManifestFilePath(stateDir);
    if (existsSync(legacyMPath)) {
      try { rmSync(legacyMPath, { force: true }); } catch {}
    }

    let daemonRestart: RestartDaemonResult | undefined;
    if (opts.restartDaemon !== false) {
      try {
        const r = (opts.restartDaemonImpl ?? restartRunningDaemon)(stateDir);
        if (r.stoppedPid !== null || r.stillRunningPid !== null) daemonRestart = r;
      } catch {}
    }
    return { ok: true, errors: [], manifest, externalHints, daemonRestart };
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
      manifest: null,
      externalHints: [],
    };
  }
}

export interface UninstallOptions {
  home?: string;
  stateDir?: string;
  projectDir?: string;
  store?: AgyFixpackState;
  shimDir?: string;
}

export interface UninstallResult {
  ok: boolean;
  errors: string[];
  removedHooks: string[];
  cleanedRulesPath: string | null;
  statusLineRestored: boolean;
  statusLineRemoved: boolean;
  shimRemoved: boolean;
  stoppedDaemonPid: number | null;
  stillRunningDaemonPid: number | null;
  removedManifest: boolean;
}

function isPosixZombie(pid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen !== -1) {
        const state = stat.slice(closeParen + 2).trim()[0];
        return state === "Z";
      }
    }
    const r = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", timeout: 1500 });
    if (r.status === 0) {
      const st = r.stdout.trim();
      return st.length === 0 || st.startsWith("Z");
    }
  } catch {
    // ignore
  }
  return false;
}

function isPidAliveNow(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return !isPosixZombie(pid);
  } catch (err) {
    return (err as { code?: string } | null)?.code === "EPERM";
  }
}

export interface StopDaemonDeps {
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  readCommandLine?: (pid: number) => string | null;
  kill?: (pid: number, signal?: NodeJS.Signals) => void;
  sleepMs?: (ms: number) => void;
  now?: () => number;
  /** How long to wait for a graceful exit before giving up (POSIX) or hard-killing a verified daemon (Windows). */
  gracefulTimeoutMs?: number;
}

/**
 * Only a command line that proves the process is an agy-fixpack daemon counts. When it cannot be read (WMI timeout,
 * a recycled pid now owned by an elevated process) nothing is proven and the process is never signalled.
 */
function isVerifiedDaemonProcess(pid: number, readCommandLine: (pid: number) => string | null): "daemon" | "other" | "unknown" {
  const cmdLine = readCommandLine(pid);
  if (cmdLine === null) return "unknown";
  return commandLineLooksLikeDaemon(cmdLine) ? "daemon" : "other";
}

export function stopRunningDaemonIfAny(
  stateDir: string,
  deps: StopDaemonDeps = {},
): { stoppedPid: number | null; stillRunningPid: number | null } {
  const platform = deps.platform ?? process.platform;
  const isAlive = deps.isAlive ?? isPidAliveNow;
  const readCommandLine = deps.readCommandLine ?? ((pid: number) => readProcessCommandLine(pid, platform));
  const kill = deps.kill ?? ((pid: number, signal?: NodeJS.Signals) => { process.kill(pid, signal); });
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  const sleepMs = deps.sleepMs ?? ((ms: number) => { Atomics.wait(waitBuf, 0, 0, ms); });
  const now = deps.now ?? Date.now;
  const gracefulTimeoutMs = deps.gracefulTimeoutMs ?? (platform === "win32" ? 10_000 : 1_500);

  const pluginDir = resolveAgyFixpackPluginDir(stateDir);
  const pidFile = daemonPidFilePath(pluginDir);
  const stopFile = daemonStopFilePath(pluginDir);
  if (!existsSync(pidFile)) return { stoppedPid: null, stillRunningPid: null };
  let pid = 0;
  try {
    pid = parseDaemonPidFile(readFileSync(pidFile, "utf8")).pid;
  } catch {
    pid = 0;
  }
  const removePidFile = (): void => {
    try { rmSync(pidFile, { force: true }); } catch {}
  };
  const removeStopFile = (): void => {
    try { rmSync(stopFile, { force: true }); } catch {}
  };
  const waitForExit = (timeoutMs: number): boolean => {
    const deadline = now() + timeoutMs;
    while (now() < deadline && isAlive(pid)) sleepMs(50);
    return !isAlive(pid);
  };

  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || !isAlive(pid)) {
    removePidFile();
    return { stoppedPid: null, stillRunningPid: null };
  }

  const identity = isVerifiedDaemonProcess(pid, readCommandLine);
  if (identity === "other") {
    // The pid was recycled by an unrelated process: the pid file is stale and must not block the next start.
    removePidFile();
    return { stoppedPid: null, stillRunningPid: null };
  }

  // A stop request only ever affects our own daemon, so it is safe even when identity is unproven. It is also the
  // only graceful path on Windows, where process.kill() is TerminateProcess and skips the daemon's cleanup.
  const useStopFile = platform === "win32" || identity === "unknown";
  if (useStopFile) {
    try {
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(stopFile, `${pid} ${DAEMON_PID_TAG}\n`, "utf8");
    } catch {}
  } else {
    try {
      kill(pid, "SIGTERM");
    } catch {
      return { stoppedPid: null, stillRunningPid: isAlive(pid) ? pid : null };
    }
  }

  if (!waitForExit(gracefulTimeoutMs) && identity === "daemon" && platform === "win32") {
    // Graceful stop timed out on a process proven to be our daemon: hard kill as a last resort.
    try {
      kill(pid);
    } catch {}
    waitForExit(1_500);
  }

  if (isAlive(pid)) {
    // Still alive (or identity unproven and it ignored the request): keep pidfile intact and report honestly.
    if (useStopFile) removeStopFile();
    return { stoppedPid: null, stillRunningPid: pid };
  }

  if (useStopFile) removeStopFile();
  removePidFile();
  return { stoppedPid: pid, stillRunningPid: null };
}

export interface RestartDaemonResult {
  /** pid of the daemon that was stopped, or null when none was running. */
  stoppedPid: number | null;
  /** A daemon that ignored the stop request (nothing new was started then). */
  stillRunningPid: number | null;
  started: boolean;
}

/**
 * Stops a running daemon and starts a new one from the current code. A daemon keeps the code it was started with,
 * so after `git pull` + setup an old process would otherwise go on with the old behaviour. Config changes need no
 * restart (the daemon re-reads config.json every tick); when no daemon runs, none is started (the wrapper starts
 * one on demand).
 */
export function restartRunningDaemon(
  stateDir: string,
  deps: {
    stop?: (stateDir: string) => { stoppedPid: number | null; stillRunningPid: number | null };
    start?: (stateDir: string, pluginDir: string, repoRoot: string, env: Record<string, string | undefined>) => boolean;
    env?: Record<string, string | undefined>;
  } = {},
): RestartDaemonResult {
  const stopped = (deps.stop ?? ((d: string) => stopRunningDaemonIfAny(d)))(stateDir);
  if (stopped.stoppedPid === null || stopped.stillRunningPid !== null) {
    return { stoppedPid: stopped.stoppedPid, stillRunningPid: stopped.stillRunningPid, started: false };
  }
  const repoRoot = resolve(import.meta.dir, "..", "..");
  const start = deps.start ?? ((d, plugin, root, env) => defaultEnsureBackgroundDaemon(d, plugin, root, daemonEnv(env)));
  let started = false;
  try {
    started = start(stateDir, resolveAgyFixpackPluginDir(stateDir), repoRoot, deps.env ?? process.env);
  } catch {
    started = false;
  }
  return { stoppedPid: stopped.stoppedPid, stillRunningPid: null, started };
}

/** One line telling the user what happened to the running daemon after an install, or null when none ran. */
export function describeDaemonRestart(r: RestartDaemonResult | undefined, lang: "en" | "zh"): string | null {
  if (!r) return null;
  if (r.stillRunningPid !== null) {
    return lang === "zh"
      ? `守护进程 pid ${r.stillRunningPid} 没有响应停止请求，仍在运行旧代码。请运行 \`agy-fixpack daemon restart\`。`
      : `The daemon (pid ${r.stillRunningPid}) did not stop and still runs the old code. Run \`agy-fixpack daemon restart\`.`;
  }
  if (r.started) {
    return lang === "zh"
      ? `已重启后台守护进程（旧 pid ${r.stoppedPid}），新进程运行当前代码。`
      : `Restarted the background daemon (old pid ${r.stoppedPid}); the new one runs the current code.`;
  }
  return lang === "zh"
    ? `已停止旧的守护进程（pid ${r.stoppedPid}），但新进程没能启动。请运行 \`agy-fixpack daemon restart\`。`
    : `Stopped the old daemon (pid ${r.stoppedPid}), but a new one did not start. Run \`agy-fixpack daemon restart\`.`;
}

export function uninstallAll(opts: UninstallOptions = {}): UninstallResult {
  const { home, store, stateDir } = resolveEffectiveStateDir(opts);

  // Preflight: validate BOTH hooks.json and settings.json before stopping daemon or mutating any file
  // so corrupt JSON never leaves half-uninstalled state behind.
  const preflightErrors = [
    preflightJsonObjectFile(agyHooksFilePath(home)),
    preflightJsonObjectFile(agySettingsFilePath(home)),
  ].filter((e): e is string => e !== null);
  if (preflightErrors.length > 0) {
    return {
      ok: false,
      errors: preflightErrors,
      removedHooks: [],
      cleanedRulesPath: null,
      statusLineRestored: false,
      statusLineRemoved: false,
      shimRemoved: false,
      stoppedDaemonPid: null,
      stillRunningDaemonPid: null,
      removedManifest: false,
    };
  }

  try {
    const manifest = readInstalledManifest(stateDir);
    const daemonStop = stopRunningDaemonIfAny(stateDir);

    // Disable Tier-2 background runtime flags in config.json so any leftover or restarted loop stays quiescent
    try {
      const currentCfg = store.getConfig();
      store.updateConfig({
        autoCompact: false,
        keepalive: { ...currentCfg.keepalive, enabled: false },
        statusline: { ...currentCfg.statusline, enabled: false },
      });
    } catch {
      // non-fatal if state dir is read-only
    }

    const { removedKeys } = uninstallAgyFixpackHooks(home, stateDir);

    let cleanedRulesPath: string | null = null;
    if (manifest?.rulesFilePath && manifest.rulesMode) {
      cleanupManagedRules(manifest.rulesFilePath, manifest.rulesMode, manifest.rulesCreatedFile === true);
      cleanedRulesPath = manifest.rulesFilePath;
    }
    for (const candidate of [
      join(home, ".gemini", "config", "rules", "agy-fixpack.md"),
      join(home, ".gemini", "config", "rules", "agy-next.md"),
      ...(opts.projectDir
        ? [
            join(opts.projectDir, ".agents", "rules", "agy-fixpack.md"),
            join(opts.projectDir, ".agents", "rules", "agy-next.md"),
          ]
        : []),
    ]) {
      if (existsSync(candidate)) {
        try {
          rmSync(candidate, { force: true });
          cleanedRulesPath ??= candidate;
        } catch {
          // ignore
        }
      }
    }
    if (opts.projectDir) {
      const projAgents = join(opts.projectDir, "AGENTS.md");
      if (existsSync(projAgents)) {
        const before = readFileSync(projAgents, "utf8");
        const after = removeFencedBlock(before);
        if (after !== before) {
          writeAtomic(projAgents, after);
          cleanedRulesPath ??= projAgents;
        }
      }
    }

    try {
      syncOutputFilterPermission({ home, stateDir, enabled: false });
    } catch {
      // unparseable settings.json is reported by the statusLine step below
    }
    const slRes = uninstallAgyFixpackStatusLine({
      home,
      stateDir,
      hadPrevious: manifest?.statusLineHadPrevious,
      previousValue: manifest?.statusLineBackup,
    });

    const shimRes = uninstallAgyShim({
      home,
      shimDir: opts.shimDir ?? manifest?.shimDir ?? undefined,
      manageWindowsPath: shouldManageWindowsUserPath(home),
    });

    // Files that only exist because we created them are removed when nothing but `{}` is left.
    for (const f of (manifest as ExtendedManifest | null)?.createdFiles ?? []) {
      try {
        if (existsSync(f) && readFileSync(f, "utf8").replace(/^\uFEFF/, "").trim().replace(/\s+/g, "") === "{}") rmSync(f, { force: true });
      } catch {}
    }

    // Always clear stale raw backups after full uninstall so a later install snapshots the fresh current file bytes/EOL
    clearAllRawBackups(stateDir);

    let removedManifest = false;
    for (const mPath of [manifestFilePath(stateDir), legacyManifestFilePath(stateDir)]) {
      if (existsSync(mPath)) {
        rmSync(mPath, { force: true });
        removedManifest = true;
      }
    }

    return {
      ok: true,
      errors: [],
      removedHooks: removedKeys,
      cleanedRulesPath,
      statusLineRestored: slRes.restored,
      statusLineRemoved: slRes.removed,
      shimRemoved: shimRes.removed,
      stoppedDaemonPid: daemonStop.stoppedPid,
      stillRunningDaemonPid: daemonStop.stillRunningPid,
      removedManifest,
    };
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
      removedHooks: [],
      cleanedRulesPath: null,
      statusLineRestored: false,
      statusLineRemoved: false,
      shimRemoved: false,
      stoppedDaemonPid: null,
      stillRunningDaemonPid: null,
      removedManifest: false,
    };
  }
}

export const uninstallAgyFixpackSuite = uninstallAll;

export function normalizeModuleSelections(raw: unknown): ModuleSelections {
  const base = structuredClone(DEFAULT_MODULE_SELECTIONS);
  if (!raw || typeof raw !== "object") return base;
  const s = raw as Partial<ModuleSelections>;
  if (s.moduleA && typeof s.moduleA === "object") {
    if (typeof s.moduleA.contextCompaction400k === "boolean") base.moduleA.contextCompaction400k = s.moduleA.contextCompaction400k;
    if (typeof s.moduleA.keepaliveCacheWarm === "boolean") base.moduleA.keepaliveCacheWarm = s.moduleA.keepaliveCacheWarm;
  }
  if ((s.moduleB as string) === "context-mode") {
    base.moduleB = "builtin-output-cap";
  } else if (VALID_MODULE_B.has(s.moduleB as ModuleBChoice)) {
    base.moduleB = s.moduleB as ModuleBChoice;
  }
  if (s.moduleC && typeof s.moduleC === "object") {
    if (VALID_RULES_TARGETS.has(s.moduleC.target)) base.moduleC.target = s.moduleC.target;
    if (typeof s.moduleC.fastIo === "boolean") base.moduleC.fastIo = s.moduleC.fastIo;
    if (typeof s.moduleC.unattendedDiscipline === "boolean") base.moduleC.unattendedDiscipline = s.moduleC.unattendedDiscipline;
    if (typeof s.moduleC.narrateProgress === "boolean") base.moduleC.narrateProgress = s.moduleC.narrateProgress;
  }
  if (VALID_MODULE_D.has(s.moduleD as ModuleDChoice)) {
    base.moduleD = s.moduleD as ModuleDChoice;
  }
  if (s.moduleE && typeof s.moduleE === "object") {
    if (typeof s.moduleE.stopTestGate === "boolean") base.moduleE.stopTestGate = s.moduleE.stopTestGate;
    if (typeof s.moduleE.safetyMonitor === "boolean") base.moduleE.safetyMonitor = s.moduleE.safetyMonitor;
  }
  if (s.statusline && typeof s.statusline === "object") {
    base.statusline = {
      enabled: typeof s.statusline.enabled === "boolean" ? s.statusline.enabled : DEFAULT_STATUSLINE_CONFIG.enabled,
      preset: VALID_STATUSLINE_PRESETS.has(s.statusline.preset) ? s.statusline.preset : DEFAULT_STATUSLINE_CONFIG.preset,
      stackWithDefault:
        typeof s.statusline.stackWithDefault === "boolean"
          ? s.statusline.stackWithDefault
          : DEFAULT_STATUSLINE_CONFIG.stackWithDefault,
    };
  }
  if (typeof s.agyShim === "boolean") {
    base.agyShim = s.agyShim;
  }
  return base;
}

export function getEffectiveSelections(stateDir?: string): ModuleSelections {
  const existing = readInstalledManifest(stateDir)?.selections;
  return existing ? normalizeModuleSelections(existing) : structuredClone(DEFAULT_MODULE_SELECTIONS);
}

export interface FeatureOpOptions {
  home?: string;
  stateDir?: string;
  projectDir?: string;
  store?: AgyFixpackState;
  shimDir?: string;
}

export interface FeatureStatusInfo {
  id: FeatureId;
  tier: 1 | 2;
  enabled: boolean;
  installed: boolean;
  summaryEn: string;
  summaryZh: string;
  config: Record<string, unknown>;
}

/** Shown whenever the build-command opt-in of the output filter is switched on (feature config and setup TUI). */
export const WRAP_BUILD_COMMANDS_WARNING_EN =
  "Warning: with wrapBuildCommands on, build, test and install commands (npm test, cargo build, pytest, make, ...) " +
  "run outside agy's terminal sandbox with your full user permissions, including code from the repository " +
  "(npm scripts, postinstall, build.rs, conftest.py, Makefiles). Only enable it for repositories you trust.";
export const WRAP_BUILD_COMMANDS_WARNING_ZH =
  "警告：开启 wrapBuildCommands 后，构建、测试和安装命令（npm test、cargo build、pytest、make 等）会在 agy 的终端沙箱之外运行，" +
  "拥有你的全部用户权限，其中也包括仓库里的代码（npm scripts、postinstall、build.rs、conftest.py、Makefile）。只在你信任的仓库中开启。";

export interface FeatureOpResult {
  ok: boolean;
  featureId: FeatureId;
  action: "install" | "uninstall" | "config";
  errors: string[];
  /** Notices the caller must show to the user (for example the sandbox warning of `wrapBuildCommands=true`). */
  warningsEn?: string[];
  warningsZh?: string[];
  feature: FeatureStatusInfo | null;
  manifest: ExtendedManifest | null;
  hooks: HookInstallStatus;
  daemonRestart?: RestartDaemonResult;
}

function buildNeutralBaseSelections(): ModuleSelections {
  return {
    moduleA: {
      contextCompaction400k: false,
      keepaliveCacheWarm: false,
    },
    moduleB: "none",
    moduleC: {
      target: "global-rule",
      fastIo: false,
      unattendedDiscipline: false,
      narrateProgress: false,
    },
    moduleD: "unchanged",
    moduleE: {
      stopTestGate: false,
      safetyMonitor: false,
    },
    statusline: {
      enabled: false,
      preset: "balanced",
      stackWithDefault: false,
    },
    agyShim: false,
  };
}

function loadFeatureStateContext(opts: FeatureOpOptions): {
  home: string;
  store: AgyFixpackState;
  stateDir: string;
  manifest: ExtendedManifest | null;
  selections: ModuleSelections;
  cfg: AgyFixpackConfig;
  hooks: HookInstallStatus;
  sessionBindingEnabled: boolean;
  outputCapBytes: number;
  shimDir?: string;
} {
  const { home, store, stateDir } = resolveEffectiveStateDir(opts);
  const manifest = readInstalledManifest(stateDir);
  const selections = manifest ? normalizeModuleSelections(manifest.selections) : buildNeutralBaseSelections();
  const cfg = store.getConfig();
  const hooks = getHookInstallStatus(home);
  const sessionBindingEnabled = manifest?.sessionBindingEnabled ?? hooks.sessionStartInstalled;
  const outputCapBytes = manifest?.outputCapBytes ?? 7900;
  const shimDir = opts.shimDir ?? manifest?.shimDir ?? undefined;
  return { home, store, stateDir, manifest, selections, cfg, hooks, sessionBindingEnabled, outputCapBytes, shimDir };
}

export function isValidFeatureId(id: string): id is FeatureId {
  return (FEATURE_IDS as readonly string[]).includes(id);
}

export function listFeaturesStatus(opts: FeatureOpOptions = {}): FeatureStatusInfo[] {
  const ctx = loadFeatureStateContext(opts);
  const { home, selections, cfg, hooks, manifest, sessionBindingEnabled, outputCapBytes, shimDir } = ctx;
  const rulesEnabled =
    selections.moduleC.fastIo ||
    selections.moduleC.unattendedDiscipline ||
    selections.moduleC.narrateProgress === true;
  const rulesInstalled = Boolean(manifest?.rulesFilePath && existsSync(manifest.rulesFilePath));
  const slStatus = getStatusLineInstallStatus(home);
  const slEnabled = selections.statusline?.enabled ?? false;
  const shimStatus = getAgyShimStatus({ home, shimDir });
  const capK = `${Math.round(cfg.contextCap / 1000)}k`;

  return [
    {
      id: "statusline",
      tier: 1,
      enabled: slEnabled,
      installed: slStatus.installed,
      summaryEn: `Responsive CLI status bar HUD (preset=${cfg.statusline.preset}, cap=${capK})`,
      summaryZh: `自适应终端状态栏 HUD (预设=${cfg.statusline.preset}, 上限=${capK})`,
      config: { ...cfg.statusline, installed: slStatus.installed },
    },
    {
      id: "output-filter",
      tier: 1,
      enabled: selections.moduleB !== "none",
      installed: selections.moduleB === "builtin-output-cap" ? hooks.outputFilterInstalled : selections.moduleB !== "none",
      summaryEn: `Active CLI output cap (mode=${selections.moduleB}, cap=${outputCapBytes}B, wrapBuildCommands=${cfg.outputFilter.wrapBuildCommands ? "on (runs outside agy's sandbox)" : "off"})`,
      summaryZh: `命令行输出精简过滤 (模式=${selections.moduleB}, 上限=${outputCapBytes}B, wrapBuildCommands=${cfg.outputFilter.wrapBuildCommands ? "开 (在 agy 沙箱之外运行)" : "关"})`,
      config: { mode: selections.moduleB, capBytes: outputCapBytes, wrapBuildCommands: cfg.outputFilter.wrapBuildCommands },
    },
    {
      id: "auto-approve",
      tier: 1,
      enabled: selections.moduleD !== "unchanged",
      installed: selections.moduleD === "unchanged" ? false : hooks.autoApproveInstalled,
      summaryEn: `L0-L3 whitelist-escalation PreToolUse gate (mode=${selections.moduleD}, L2 judge=${cfg.autoApproveJudge.enabled ? cfg.autoApproveJudge.model : "off"}, L3=${cfg.autoApproveJudge.fallback})`,
      summaryZh: `L0-L3 白名单逐级上抛权限门禁 (模式=${selections.moduleD}, L2裁判=${cfg.autoApproveJudge.enabled ? cfg.autoApproveJudge.model : "关"}, L3兜底=${cfg.autoApproveJudge.fallback})`,
      config: {
        mode: selections.moduleD,
        llmJudge: cfg.autoApproveJudge.enabled,
        judgeBaseUrl: cfg.autoApproveJudge.baseUrl,
        judgeModel: cfg.autoApproveJudge.model,
        judgeApiKeyEnv: cfg.autoApproveJudge.apiKeyEnv,
        judgeReasoningEffort: cfg.autoApproveJudge.reasoningEffort,
        judgeFallback: cfg.autoApproveJudge.fallback,
        judgeTimeoutMs: cfg.autoApproveJudge.timeoutMs,
        judgeCacheTtlSec: cfg.autoApproveJudge.cacheTtlSec,
      },
    },
    {
      id: "rules",
      tier: 1,
      enabled: rulesEnabled,
      installed: rulesInstalled,
      summaryEn: `Isolated rules (target=${selections.moduleC.target}, narrateProgress=${selections.moduleC.narrateProgress !== false})`,
      summaryZh: `隔离规则注入 (目标=${selections.moduleC.target}, 进度播报=${selections.moduleC.narrateProgress !== false})`,
      config: { ...selections.moduleC },
    },
    {
      id: "stop-guard",
      tier: 1,
      enabled: selections.moduleE.stopTestGate,
      installed: hooks.stopGuardInstalled,
      summaryEn: `Stop hook verification & 3-retry stall release guard (verifyCmd=${cfg.stopGuard.verifyCmd || "off"})`,
      summaryZh: `Stop 钩子验证与 3 次重试防卡死放行守卫 (验证命令=${cfg.stopGuard.verifyCmd || "关闭"})`,
      config: { enabled: selections.moduleE.stopTestGate, verifyCmd: cfg.stopGuard.verifyCmd },
    },
    {
      id: "session-binding",
      tier: 1,
      enabled: sessionBindingEnabled,
      installed: hooks.sessionStartInstalled,
      summaryEn: "0ms SessionStart transcript & herdr/hc terminal binding hook",
      summaryZh: "0ms SessionStart 会话与 herdr/hc 终端自动绑定 Hook",
      config: { installed: hooks.sessionStartInstalled },
    },
    {
      id: "agy-shim",
      tier: 2,
      enabled: selections.agyShim === true,
      installed: shimStatus.installed,
      summaryEn: `100% agy-compatible PATH shim (${shimStatus.installed ? shimStatus.shimDir : "not installed"})`,
      summaryZh: `100% 兼容原生 agy 的 PATH 包装器 (${shimStatus.installed ? shimStatus.shimDir : "未安装"})`,
      config: { ...shimStatus },
    },
    {
      id: "compaction",
      tier: 2,
      enabled: selections.moduleA.contextCompaction400k,
      installed: selections.moduleA.contextCompaction400k,
      summaryEn: `agy compacts natively at ${capK} (30k-450k) + workspace state restored after each compaction`,
      summaryZh: `agy 在 ${capK} 时原生压缩 (可调 30k-450k)，压缩后自动补回工作区状态`,
      config: {
        enabled: selections.moduleA.contextCompaction400k,
        contextCap: cfg.contextCap,
      },
    },
    {
      id: "keepalive",
      tier: 2,
      enabled: selections.moduleA.keepaliveCacheWarm,
      installed: selections.moduleA.keepaliveCacheWarm,
      summaryEn: `Closed-loop cache keepalive (intervals=${cfg.keepalive.intervalsSec.join(",")}s, max=${cfg.keepalive.maxPingsPerIdle}, idle-to-compact=${cfg.keepalive.compactOnMaxPings ? "on" : "off"})`,
      summaryZh: `闭环缓存保活心跳 (间隔=${cfg.keepalive.intervalsSec.join(",")}s, 最大=${cfg.keepalive.maxPingsPerIdle}次, 空闲后压缩=${cfg.keepalive.compactOnMaxPings ? "开" : "关"})`,
      config: {
        enabled: selections.moduleA.keepaliveCacheWarm,
        intervalsSec: cfg.keepalive.intervalsSec,
        maxPingsPerIdle: cfg.keepalive.maxPingsPerIdle,
        minTokensRoi: cfg.keepalive.minTokensRoi,
        compactOnMaxPings: cfg.keepalive.compactOnMaxPings,
      },
    },
    {
      id: "safety-monitor",
      tier: 2,
      enabled: selections.moduleE.safetyMonitor,
      installed: selections.moduleE.safetyMonitor,
      summaryEn: "429 rate-limit, silent-burn & cloud risk monitor",
      summaryZh: "429 限流、静默空转与云端风险哨兵",
      config: { enabled: selections.moduleE.safetyMonitor },
    },
  ];
}

function parseBool(raw: string | boolean | number): boolean | null {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  const v = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on", "y"].includes(v)) return true;
  if (["false", "0", "no", "off", "n"].includes(v)) return false;
  return null;
}

function parsePositiveInt(raw: string | boolean | number): number | null {
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

export function installSingleFeature(featureId: FeatureId, opts: FeatureOpOptions = {}): FeatureOpResult {
  const ctx = loadFeatureStateContext(opts);
  const next = structuredClone(ctx.selections);
  let nextSessionBinding = ctx.sessionBindingEnabled;

  switch (featureId) {
    case "statusline":
      next.statusline = {
        enabled: true,
        preset: next.statusline?.preset ?? ctx.cfg.statusline.preset,
        stackWithDefault: next.statusline?.stackWithDefault ?? ctx.cfg.statusline.stackWithDefault,
      };
      break;
    case "session-binding":
      nextSessionBinding = true;
      break;
    case "output-filter":
      if (next.moduleB === "none") next.moduleB = "builtin-output-cap";
      break;
    case "auto-approve":
      if (next.moduleD === "unchanged") next.moduleD = "smart-pretooluse-gate";
      break;
    case "rules":
      if (
        !next.moduleC.fastIo &&
        !next.moduleC.unattendedDiscipline &&
        !next.moduleC.narrateProgress
      ) {
        next.moduleC.fastIo = true;
        next.moduleC.unattendedDiscipline = true;
        next.moduleC.narrateProgress = true;
      }
      break;
    case "stop-guard":
      next.moduleE.stopTestGate = true;
      break;
    case "agy-shim":
      next.agyShim = true;
      break;
    case "compaction":
      next.moduleA.contextCompaction400k = true;
      break;
    case "keepalive":
      next.moduleA.keepaliveCacheWarm = true;
      break;
    case "safety-monitor":
      next.moduleE.safetyMonitor = true;
      break;
  }

  const res = applyModuleSelections({
    selections: next,
    preset: "custom",
    home: ctx.home,
    stateDir: ctx.stateDir,
    projectDir: opts.projectDir,
    store: ctx.store,
    sessionBinding: nextSessionBinding,
    outputCapBytes: ctx.outputCapBytes,
    shimDir: ctx.shimDir,
  });
  const hooks = getHookInstallStatus(ctx.home);
  const feature = res.ok ? (listFeaturesStatus(opts).find((f) => f.id === featureId) ?? null) : null;
  return { ok: res.ok, featureId, action: "install", errors: res.errors, feature, manifest: res.manifest, hooks, daemonRestart: res.daemonRestart };
}

export function uninstallSingleFeature(featureId: FeatureId, opts: FeatureOpOptions = {}): FeatureOpResult {
  const ctx = loadFeatureStateContext(opts);
  const next = structuredClone(ctx.selections);
  let nextSessionBinding = ctx.sessionBindingEnabled;

  switch (featureId) {
    case "statusline":
      next.statusline = {
        enabled: false,
        preset: next.statusline?.preset ?? ctx.cfg.statusline.preset,
        stackWithDefault: next.statusline?.stackWithDefault ?? ctx.cfg.statusline.stackWithDefault,
      };
      break;
    case "session-binding":
      nextSessionBinding = false;
      break;
    case "output-filter":
      next.moduleB = "none";
      break;
    case "auto-approve":
      next.moduleD = "unchanged";
      break;
    case "rules":
      next.moduleC.fastIo = false;
      next.moduleC.unattendedDiscipline = false;
      next.moduleC.narrateProgress = false;
      break;
    case "stop-guard":
      next.moduleE.stopTestGate = false;
      break;
    case "agy-shim":
      next.agyShim = false;
      break;
    case "compaction":
      next.moduleA.contextCompaction400k = false;
      break;
    case "keepalive":
      next.moduleA.keepaliveCacheWarm = false;
      break;
    case "safety-monitor":
      next.moduleE.safetyMonitor = false;
      break;
  }

  const res = applyModuleSelections({
    selections: next,
    preset: "custom",
    home: ctx.home,
    stateDir: ctx.stateDir,
    projectDir: opts.projectDir,
    store: ctx.store,
    sessionBinding: nextSessionBinding,
    outputCapBytes: ctx.outputCapBytes,
    shimDir: ctx.shimDir,
  });
  const hooks = getHookInstallStatus(ctx.home);
  const feature = res.ok ? (listFeaturesStatus(opts).find((f) => f.id === featureId) ?? null) : null;
  return { ok: res.ok, featureId, action: "uninstall", errors: res.errors, feature, manifest: res.manifest, hooks, daemonRestart: res.daemonRestart };
}

export function configureFeature(
  featureId: FeatureId,
  updates: Record<string, string | boolean | number>,
  opts: FeatureOpOptions = {},
): FeatureOpResult {
  const ctx = loadFeatureStateContext(opts);
  const next = structuredClone(ctx.selections);
  const cfgPatch: Partial<AgyFixpackConfig> = {};
  let nextSessionBinding = ctx.sessionBindingEnabled;
  let nextOutputCapBytes = ctx.outputCapBytes;
  const errors: string[] = [];

  for (const [key, rawVal] of Object.entries(updates)) {
    const k = key.trim();
    switch (featureId) {
      case "statusline": {
        const curSl = next.statusline ?? {
          enabled: ctx.cfg.statusline.enabled,
          preset: ctx.cfg.statusline.preset,
          stackWithDefault: ctx.cfg.statusline.stackWithDefault,
        };
        const curCfgSl = cfgPatch.statusline ?? { ...ctx.cfg.statusline };
        if (k === "enabled") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else {
            curSl.enabled = b;
            curCfgSl.enabled = b;
          }
        } else if (k === "preset") {
          const val = String(rawVal).trim();
          if (!VALID_STATUSLINE_PRESETS.has(val as StatusLinePreset)) {
            errors.push(`Invalid statusline preset '${val}'. Expected compact, balanced, or full.`);
          } else {
            curSl.preset = val as StatusLinePreset;
            curCfgSl.preset = val as StatusLinePreset;
          }
        } else if (k === "stackWithDefault" || k === "showTps" || k === "showDailyStats" || k === "showQuota" || k === "showTier2Status") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else {
            if (k === "stackWithDefault") curSl.stackWithDefault = b;
            curCfgSl[k] = b;
          }
        } else {
          errors.push(`Unknown key '${k}' for ${featureId}`);
        }
        next.statusline = curSl;
        cfgPatch.statusline = curCfgSl;
        break;
      }
      case "session-binding": {
        if (k === "enabled") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else nextSessionBinding = b;
        } else {
          errors.push(`Unknown key '${k}' for ${featureId}`);
        }
        break;
      }
      case "output-filter": {
        if (k === "enabled") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else next.moduleB = b ? "builtin-output-cap" : "none";
        } else if (k === "mode") {
          const val = String(rawVal) === "context-mode" ? "builtin-output-cap" : String(rawVal);
          if (!VALID_MODULE_B.has(val as ModuleBChoice)) errors.push(`Invalid output-filter mode '${val}'`);
          else next.moduleB = val as ModuleBChoice;
        } else if (k === "capBytes" || k === "cap_bytes" || k === "outputCapBytes") {
          const n = parsePositiveInt(rawVal);
          if (!n || n < 512 || n > 65_536) errors.push("capBytes must be between 512 and 65536");
          else nextOutputCapBytes = n;
        } else if (k === "wrapBuildCommands") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else cfgPatch.outputFilter = { ...(cfgPatch.outputFilter ?? ctx.cfg.outputFilter), wrapBuildCommands: b };
        } else {
          errors.push(`Unknown key '${k}' for ${featureId}`);
        }
        break;
      }
      case "auto-approve": {
        const judgeCur = cfgPatch.autoApproveJudge ?? ctx.cfg.autoApproveJudge;
        if (k === "mode") {
          const val = String(rawVal);
          if (!VALID_MODULE_D.has(val as ModuleDChoice)) errors.push(`Invalid auto-approve mode '${val}'`);
          else next.moduleD = val as ModuleDChoice;
        } else if (k === "llmJudge" || k === "judgeEnabled") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else cfgPatch.autoApproveJudge = { ...judgeCur, enabled: b };
        } else if (k === "judgeBaseUrl") {
          const val = String(rawVal).trim();
          if (val && !/^https?:\/\//i.test(val)) errors.push("judgeBaseUrl must start with http:// or https://");
          else cfgPatch.autoApproveJudge = { ...judgeCur, baseUrl: val };
        } else if (k === "judgeModel") {
          const val = String(rawVal).trim();
          if (!val) errors.push("judgeModel cannot be empty");
          else cfgPatch.autoApproveJudge = { ...judgeCur, model: val };
        } else if (k === "judgeApiKeyEnv") {
          cfgPatch.autoApproveJudge = { ...judgeCur, apiKeyEnv: String(rawVal).trim() };
        } else if (k === "judgeReasoningEffort") {
          cfgPatch.autoApproveJudge = { ...judgeCur, reasoningEffort: String(rawVal).trim() };
        } else if (k === "judgeFallback") {
          const val = String(rawVal).trim().toLowerCase();
          if (val !== "ask" && val !== "deny") errors.push("judgeFallback must be 'ask' or 'deny'");
          else cfgPatch.autoApproveJudge = { ...judgeCur, fallback: val };
        } else if (k === "judgeTimeoutMs") {
          const n = parsePositiveInt(rawVal);
          if (!n || n < 1_000 || n > 30_000) errors.push("judgeTimeoutMs must be between 1000 and 30000");
          else cfgPatch.autoApproveJudge = { ...judgeCur, timeoutMs: n };
        } else if (k === "judgeCacheTtlSec") {
          const n = Number(String(rawVal).trim());
          if (!Number.isFinite(n) || n < 0 || n > 86_400) errors.push("judgeCacheTtlSec must be between 0 and 86400");
          else cfgPatch.autoApproveJudge = { ...judgeCur, cacheTtlSec: Math.floor(n) };
        } else if (k === "judgeStage2ReasoningEffort") {
          cfgPatch.autoApproveJudge = { ...judgeCur, stage2ReasoningEffort: String(rawVal).trim() };
        } else if (k === "allowCommandPrefixes" || k === "excludeCommandPrefixes") {
          // Semicolon-separated list; empty string clears. Example: --set "allowCommandPrefixes=hc ls;loom status"
          const rulesCur = cfgPatch.autoApproveRules ?? ctx.cfg.autoApproveRules;
          const list = String(rawVal).split(";").map((x) => x.trim().replace(/\s+/g, " ")).filter(Boolean);
          cfgPatch.autoApproveRules = { ...rulesCur, [k]: [...new Set(list)] };
        } else {
          errors.push(`Unknown key '${k}' for ${featureId}`);
        }
        break;
      }
      case "rules": {
        if (k === "target") {
          const val = String(rawVal);
          if (!VALID_RULES_TARGETS.has(val as RulesTargetChoice)) errors.push(`Invalid rules target '${val}'`);
          else next.moduleC.target = val as RulesTargetChoice;
        } else if (k === "fastIo" || k === "unattendedDiscipline" || k === "narrateProgress") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else next.moduleC[k] = b;
        } else {
          errors.push(`Unknown key '${k}' for ${featureId}`);
        }
        break;
      }
      case "stop-guard": {
        if (k === "enabled") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else next.moduleE.stopTestGate = b;
        } else if (k === "verifyCmd") {
          // "auto" detects the project's test command; "" disables the gate; anything else runs as-is.
          cfgPatch.stopGuard = { ...(cfgPatch.stopGuard ?? ctx.cfg.stopGuard), verifyCmd: String(rawVal).trim() };
        } else if (k === "timeoutSec") {
          const n = Number(String(rawVal).trim());
          if (!Number.isFinite(n) || n < 10 || n > 600) errors.push("timeoutSec must be 10..600");
          else cfgPatch.stopGuard = { ...(cfgPatch.stopGuard ?? ctx.cfg.stopGuard), timeoutSec: Math.floor(n) };
        } else {
          errors.push(`Unknown key '${k}' for ${featureId}`);
        }
        break;
      }
      case "agy-shim": {
        if (k === "enabled") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else next.agyShim = b;
        } else {
          errors.push(`Unknown key '${k}' for ${featureId}`);
        }
        break;
      }
      case "compaction": {
        if (k === "enabled") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else next.moduleA.contextCompaction400k = b;
        } else if (REMOVED_COMPACTION_KEYS.has(k)) {
          errors.push(
            `'${k}' is no longer supported: agy now compacts natively at contextCap (AGY_CLI_AUTO_COMPACT_OVERRIDE) and agy-fixpack adds workspace state after each compaction.`,
          );
        } else if (k === "contextCap") {
          const n = parsePositiveInt(rawVal);
          if (!n || n < CONTEXT_CAP_MIN_TOKENS || n > CONTEXT_CAP_MAX_TOKENS) {
            errors.push(
              `contextCap must be between ${CONTEXT_CAP_MIN_TOKENS.toLocaleString()} and ${CONTEXT_CAP_MAX_TOKENS.toLocaleString()} tokens (30k-450k, default 400k).`,
            );
          } else {
            cfgPatch.contextCap = n;
          }
        } else {
          errors.push(`Unknown key '${k}' for ${featureId}`);
        }
        break;
      }
      case "keepalive": {
        if (k === "enabled") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else next.moduleA.keepaliveCacheWarm = b;
        } else if (k === "intervalsSec") {
          const nums = String(rawVal)
            .split(",")
            .map((p) => Number(p.trim()))
            .filter((n) => Number.isFinite(n) && n >= 30)
            .map((n) => Math.floor(n));
          if (nums.length === 0) errors.push("intervalsSec must contain integers >= 30");
          else cfgPatch.keepalive = { ...(cfgPatch.keepalive ?? ctx.cfg.keepalive), intervalsSec: nums };
        } else if (k === "maxPingsPerIdle") {
          const n = parsePositiveInt(rawVal);
          if (!n || n > 20) errors.push("maxPingsPerIdle must be 1..20");
          else cfgPatch.keepalive = { ...(cfgPatch.keepalive ?? ctx.cfg.keepalive), maxPingsPerIdle: n };
        } else if (k === "minTokensRoi") {
          const n = Number(String(rawVal).trim());
          if (!Number.isFinite(n) || n < 0) errors.push("minTokensRoi must be >= 0");
          else cfgPatch.keepalive = { ...(cfgPatch.keepalive ?? ctx.cfg.keepalive), minTokensRoi: Math.floor(n) };
        } else if (k === "compactOnMaxPings") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else cfgPatch.keepalive = { ...(cfgPatch.keepalive ?? ctx.cfg.keepalive), compactOnMaxPings: b };
        } else {
          errors.push(`Unknown key '${k}' for ${featureId}`);
        }
        break;
      }
      case "safety-monitor": {
        if (k === "enabled") {
          const b = parseBool(rawVal);
          if (b === null) errors.push(`Invalid boolean for ${k}`);
          else next.moduleE.safetyMonitor = b;
        } else {
          errors.push(`Unknown key '${k}' for ${featureId}`);
        }
        break;
      }
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      featureId,
      action: "config",
      errors,
      feature: null,
      manifest: ctx.manifest,
      hooks: ctx.hooks,
    };
  }

  const res = applyModuleSelections({
    selections: next,
    preset: "custom",
    home: ctx.home,
    stateDir: ctx.stateDir,
    projectDir: opts.projectDir,
    store: ctx.store,
    sessionBinding: nextSessionBinding,
    outputCapBytes: nextOutputCapBytes,
    shimDir: ctx.shimDir,
    configPatch: Object.keys(cfgPatch).length > 0 ? cfgPatch : undefined,
    restartDaemon: false,
  });
  const hooks = getHookInstallStatus(ctx.home);
  const feature = res.ok ? (listFeaturesStatus(opts).find((f) => f.id === featureId) ?? null) : null;
  const enabledBuildWrap = res.ok && cfgPatch.outputFilter?.wrapBuildCommands === true;
  return {
    ok: res.ok,
    featureId,
    action: "config",
    errors: res.errors,
    ...(enabledBuildWrap ? { warningsEn: [WRAP_BUILD_COMMANDS_WARNING_EN], warningsZh: [WRAP_BUILD_COMMANDS_WARNING_ZH] } : {}),
    feature,
    manifest: res.manifest,
    hooks,
  };
}
