import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { HerdrPane, SafetyAlert } from "../shared/types.ts";
import { parseAgyTranscriptSteps, readBoundedTail } from "./compaction/extractor.ts";
import { getAgyFixpackState, MAX_PERSISTED_SAFETY_LOG_OFFSETS, type AgyFixpackState } from "./state.ts";

const RATE_LIMIT_RE = /(?:HTTP\s*429|RESOURCE_EXHAUSTED|rate[\s_-]?limit|quota exceeded)/i;
const RATE_LIMIT_WINDOW_MS = 180_000;
const SAFETY_TAIL_BYTES = 64 * 1024;

// Real agy logs print ~7 lines per monitor evaluation (Starting / Trajectory / Calling LLM / response / parsed /
// Evaluation complete / FINISHED) plus `SKIPPED` lines for monitors that did not run. Count each evaluation exactly
// once via its FINISHED line, and treat only `triggered=true` as a risk signal.
const MONITOR_FINISHED_RE = /\bMonitor\s+(sir_flash_lite|severe_internal_risks_agy)\s+FINISHED:\s*triggered=(true|false)(?:,\s*reason="([^"]*)")?/i;
const SIR_COUNT_HINT_RE = /\bsir_flash_lite\b[^\n]{0,120}?(?:count|calls|requests|used)\s*[:=]\s*(\d+)/i;
const GLOG_SPLIT_RE = /(?=[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s)/;
const GLOG_TIME_RE = /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d+)/;

const SIR_WINDOW_MS = 5 * 60 * 60 * 1000;
const SIR_CLIFF_LIMIT = 4_400;
const DEFAULT_SIR_WARN_THRESHOLD = 3_800;
const DEFAULT_SIR_CRITICAL_THRESHOLD = 4_200;
const SEVERE_RISK_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_SEVERE_RISK_BURST_THRESHOLD = 3;
const CLOUD_ALERT_COOLDOWN_MS = 5 * 60 * 1000;
/** A `triggered=true` monitor verdict older than this is history, not something to alert on now. */
const SIR_TRIGGER_RECENT_MS = 15 * 60 * 1000;
/** At most one rate-limit alert per pane in this window (each new 429 would otherwise flush the alert list). */
const RATE_LIMIT_ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_INITIAL_LOG_READ_BYTES = 2 * 1024 * 1024;
const MAX_INCREMENTAL_READ_BYTES = 2 * 1024 * 1024;

const SAFETY_LOG_FILE_RE = /^(?:cli(?:-[^\\/]+)?\.log|language_server(?:[^\\/]*)\.log)$/i;
const CLI_TIMESTAMPED_LOG_RE = /^cli-.+\.log$/i;

export interface AntigravitySafetyScanOptions {
  logDirs?: readonly string[];
  sirWarnThreshold?: number;
  sirCriticalThreshold?: number;
  severeRiskBurstThreshold?: number;
  alertCooldownMs?: number;
  nowMs?: number;
}

export interface AntigravitySafetyScanResult {
  filesScanned: number;
  bytesRead: number;
  sirFlashLiteCount5h: number;
  severeInternalRisksCount15m: number;
  alerts: SafetyAlert[];
}

export interface TickSafetyMonitorOptions {
  scanCloudLogs?: boolean;
  logDirs?: readonly string[];
  sirWarnThreshold?: number;
  sirCriticalThreshold?: number;
  severeRiskBurstThreshold?: number;
}

export function redactLogSecrets(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|authorization|cookie)\s*([:=])\s*["']?[^\s"',;}{]+["']?/gi,
      "$1$2[REDACTED]",
    )
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|ya29\.[0-9A-Za-z._-]{12,})/g, "[REDACTED]");
}

export function splitGlogLines(chunk: string): string[] {
  const out: string[] = [];
  for (const rawLine of chunk.split(/\r?\n/)) {
    if (!rawLine) continue;
    const parts = rawLine.split(GLOG_SPLIT_RE);
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function parseLogLineTimestampMs(line: string, fallbackMs: number): number {
  const isoMatch = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(line);
  if (isoMatch?.[1]) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed) && parsed <= fallbackMs + 60_000) {
      return Math.min(parsed, fallbackMs);
    }
  }
  const glogMatch = GLOG_TIME_RE.exec(line);
  if (glogMatch) {
    const nowDate = new Date(fallbackMs);
    const month = Number(glogMatch[1]) - 1;
    const day = Number(glogMatch[2]);
    const hour = Number(glogMatch[3]);
    const minute = Number(glogMatch[4]);
    const second = Number(glogMatch[5]);
    const candidate = new Date(nowDate.getFullYear(), month, day, hour, minute, second).getTime();
    if (Number.isFinite(candidate)) {
      if (candidate > fallbackMs + 24 * 60 * 60 * 1000) {
        const prevYear = new Date(nowDate.getFullYear() - 1, month, day, hour, minute, second).getTime();
        return Number.isFinite(prevYear) ? Math.min(prevYear, fallbackMs) : fallbackMs;
      }
      return Math.min(candidate, fallbackMs);
    }
  }
  return fallbackMs;
}

function defaultAntigravityLogDirs(): string[] {
  const roots = new Set<string>();
  const envDir = process.env["ANTIGRAVITY_APP_DATA_DIR"];
  if (envDir && envDir.trim()) roots.add(envDir.trim());
  const home = homedir();
  roots.add(join(home, ".gemini", "antigravity-cli"));
  roots.add(join(home, ".gemini", "antigravity"));

  const dirs: string[] = [];
  for (const root of roots) {
    dirs.push(root, join(root, "log"), join(root, "logs"));
  }
  return dirs;
}

interface SafetyLogFile {
  path: string;
  mtimeMs: number;
}

function collectDedupedSafetyLogFiles(logDirs: readonly string[]): SafetyLogFile[] {
  const candidates: Array<{ rawPath: string; canonical: string; name: string; dev: number; ino: number; mtimeMs: number }> = [];
  const seenCanonical = new Set<string>();
  const seenInodes = new Set<string>();

  for (const dir of logDirs) {
    if (!dir || !existsSync(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!SAFETY_LOG_FILE_RE.test(name)) continue;
      const fullPath = join(dir, name);
      try {
        const canonical = realpathSync(fullPath);
        if (seenCanonical.has(canonical)) continue;
        const st = statSync(canonical);
        if (!st.isFile()) continue;
        const inodeKey = st.ino > 0 ? `${st.dev}:${st.ino}` : "";
        if (inodeKey && seenInodes.has(inodeKey)) continue;
        seenCanonical.add(canonical);
        if (inodeKey) seenInodes.add(inodeKey);
        candidates.push({ rawPath: fullPath, canonical, name, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs });
      } catch {
        continue;
      }
    }
  }

  const hasTimestampedCliLogs = candidates.some((c) => CLI_TIMESTAMPED_LOG_RE.test(c.name));
  // Only the newest logs are tracked (the persisted offset table holds a bounded number of files); agy writes one
  // cli-<timestamp>.log per run, so old runs pile up and must not crowd out today's log.
  return candidates
    .filter((c) => !(hasTimestampedCliLogs && c.name.toLowerCase() === "cli.log"))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
    .slice(0, MAX_PERSISTED_SAFETY_LOG_OFFSETS)
    .map((c) => ({ path: c.canonical, mtimeMs: c.mtimeMs }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function readLogDeltaBytes(
  filePath: string,
  prevOffset: number | undefined,
  prevIno: number | undefined,
): { text: string; nextOffset: number; bytesRead: number; dev: number; ino: number } | null {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  const sameFile =
    prevOffset !== undefined &&
    st.size >= prevOffset &&
    (st.ino === 0 || prevIno === undefined || prevIno === 0 || st.ino === prevIno);

  const startOffset = sameFile
    ? prevOffset!
    : st.size > MAX_INITIAL_LOG_READ_BYTES
      ? st.size - MAX_INITIAL_LOG_READ_BYTES
      : 0;

  const remaining = st.size - startOffset;
  if (remaining <= 0) {
    return { text: "", nextOffset: st.size, bytesRead: 0, dev: st.dev, ino: st.ino };
  }

  const toRead = Math.min(remaining, MAX_INCREMENTAL_READ_BYTES);
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, startOffset);
    let chunk = buf.subarray(0, bytesRead);
    let consumed = bytesRead;
    // Only consume complete lines: a `Monitor … FINISHED` line cut by a concurrent write or by the read limit is
    // picked up whole on the next scan instead of being split and lost. A single line longer than the read limit
    // is consumed anyway so the offset can never stall.
    const lastNl = chunk.lastIndexOf(0x0a);
    if (lastNl >= 0) {
      consumed = lastNl + 1;
      chunk = chunk.subarray(0, consumed);
    } else if (bytesRead < MAX_INCREMENTAL_READ_BYTES) {
      consumed = 0;
      chunk = chunk.subarray(0, 0);
    }
    if (!sameFile && startOffset > 0) {
      // Initial read starting mid-file: drop the partial first line.
      const firstNl = chunk.indexOf(0x0a);
      chunk = firstNl >= 0 ? chunk.subarray(firstNl + 1) : chunk.subarray(0, 0);
    }
    return {
      text: chunk.toString("utf8"),
      nextOffset: startOffset + consumed,
      bytesRead: consumed,
      dev: st.dev,
      ino: st.ino,
    };
  } finally {
    closeSync(fd);
  }
}

export function scanAntigravitySafetyLogs(
  store: AgyFixpackState = getAgyFixpackState(),
  options: AntigravitySafetyScanOptions = {},
): AntigravitySafetyScanResult {
  const nowMs = options.nowMs ?? Date.now();
  const sirWarnThreshold = options.sirWarnThreshold ?? DEFAULT_SIR_WARN_THRESHOLD;
  const sirCriticalThreshold = options.sirCriticalThreshold ?? DEFAULT_SIR_CRITICAL_THRESHOLD;
  const severeRiskBurstThreshold = options.severeRiskBurstThreshold ?? DEFAULT_SEVERE_RISK_BURST_THRESHOLD;
  const alertCooldownMs = options.alertCooldownMs ?? CLOUD_ALERT_COOLDOWN_MS;
  const logDirs = options.logDirs ?? defaultAntigravityLogDirs();

  const files = collectDedupedSafetyLogFiles(logDirs);
  const cloud = store.cloudSafetyState;

  cloud.sirFlashLiteTimestamps = cloud.sirFlashLiteTimestamps.filter((ts) => nowMs - ts <= SIR_WINDOW_MS);
  cloud.severeInternalRisksTimestamps = cloud.severeInternalRisksTimestamps.filter(
    (ts) => nowMs - ts <= SEVERE_RISK_WINDOW_MS,
  );

  let filesScanned = 0;
  let totalBytesRead = 0;
  let newSirMatches = 0;
  let maxSirCountHint = 0;
  let newSevereMatches = 0;
  let newSirTriggered = 0;
  let latestSirTriggerReason = "";
  let latestSevereSnippet = "";
  let latestSevereFile = "";

  for (const { path: filePath, mtimeMs } of files) {
    const prev = store.safetyLogOffsets.get(filePath);
    if (!prev && nowMs - mtimeMs > SIR_WINDOW_MS) {
      // Untouched for longer than the widest alert window: nothing in it can count, so start tracking at EOF
      // instead of re-reading old history.
      try {
        const st = statSync(filePath);
        store.safetyLogOffsets.set(filePath, { offset: st.size, dev: st.dev, ino: st.ino, updatedAtMs: nowMs, mtimeMs });
        store.markDirty();
      } catch {}
      continue;
    }
    const delta = readLogDeltaBytes(filePath, prev?.offset, prev?.ino);
    if (!delta) continue;
    filesScanned += 1;

    if (delta.bytesRead > 0) {
      totalBytesRead += delta.bytesRead;
      store.safetyLogOffsets.set(filePath, {
        offset: delta.nextOffset,
        dev: delta.dev,
        ino: delta.ino,
        updatedAtMs: nowMs,
        mtimeMs,
      });
      store.markDirty();

      const lines = splitGlogLines(delta.text);
      for (const line of lines) {
        const hintMatch = SIR_COUNT_HINT_RE.exec(line);
        if (hintMatch?.[1]) {
          const parsedCount = Number(hintMatch[1]);
          if (Number.isFinite(parsedCount) && parsedCount > maxSirCountHint) maxSirCountHint = parsedCount;
        }
        const fin = MONITOR_FINISHED_RE.exec(line);
        if (!fin) continue;
        const monitor = fin[1]!.toLowerCase();
        const triggered = fin[2]!.toLowerCase() === "true";
        const ts = parseLogLineTimestampMs(line, nowMs);
        if (monitor === "sir_flash_lite") {
          if (nowMs - ts <= SIR_WINDOW_MS) {
            cloud.sirFlashLiteTimestamps.push(ts);
            newSirMatches += 1;
          }
          if (triggered && nowMs - ts <= SIR_TRIGGER_RECENT_MS) {
            newSirTriggered += 1;
            latestSirTriggerReason = redactLogSecrets(fin[3] ?? line).slice(0, 220);
          }
        } else if (triggered && nowMs - ts <= SEVERE_RISK_WINDOW_MS) {
          cloud.severeInternalRisksTimestamps.push(ts);
          newSevereMatches += 1;
          latestSevereSnippet = redactLogSecrets(fin[3] ?? line).slice(0, 180);
          latestSevereFile = basename(filePath);
        }
      }
    } else if (!prev) {
      store.safetyLogOffsets.set(filePath, {
        offset: delta.nextOffset,
        dev: delta.dev,
        ino: delta.ino,
        updatedAtMs: nowMs,
        mtimeMs,
      });
    }
  }

  if (cloud.sirFlashLiteTimestamps.length > 6_000) {
    cloud.sirFlashLiteTimestamps = cloud.sirFlashLiteTimestamps.slice(-6_000);
  }
  if (cloud.severeInternalRisksTimestamps.length > 200) {
    cloud.severeInternalRisksTimestamps = cloud.severeInternalRisksTimestamps.slice(-200);
  }

  const effectiveSirCount = Math.max(cloud.sirFlashLiteTimestamps.length, maxSirCountHint);
  const severeCount = cloud.severeInternalRisksTimestamps.length;
  const alerts: SafetyAlert[] = [];

  if (
    (newSirMatches > 0 || maxSirCountHint > 0) &&
    effectiveSirCount >= sirWarnThreshold &&
    (cloud.lastSirAlertAtMs === null || nowMs - cloud.lastSirAlertAtMs >= alertCooldownMs)
  ) {
    const isCritical = effectiveSirCount >= sirCriticalThreshold;
    const alert: SafetyAlert = {
      id: `sir-cliff-${nowMs}`,
      paneId: "__global__",
      kind: "sir_flash_lite_cliff",
      severity: isCritical ? "critical" : "warn",
      message: `Antigravity sir_flash_lite volume at ${effectiveSirCount.toLocaleString()} / ${SIR_CLIFF_LIMIT.toLocaleString()} (5h window). Slow down unattended loops before hitting the cloud safety cliff.`,
      detectedAt: new Date(nowMs).toISOString(),
    };
    cloud.lastSirAlertAtMs = nowMs;
    store.addAlert(alert);
    alerts.push(alert);
  }

  if (newSirTriggered > 0 && (cloud.lastSirTriggerAlertAtMs == null || nowMs - cloud.lastSirTriggerAlertAtMs >= alertCooldownMs)) {
    const alert: SafetyAlert = {
      id: `sir-triggered-${nowMs}`,
      paneId: "__global__",
      kind: "sir_flash_lite_triggered",
      severity: "warn",
      message: `Antigravity's sir_flash_lite monitor flagged ${newSirTriggered} agent step(s): ${latestSirTriggerReason || "see cli log"}`,
      detectedAt: new Date(nowMs).toISOString(),
    };
    cloud.lastSirTriggerAlertAtMs = nowMs;
    store.addAlert(alert);
    alerts.push(alert);
  }

  if (
    newSevereMatches > 0 &&
    severeCount >= severeRiskBurstThreshold &&
    (cloud.lastSevereRiskAlertAtMs === null || nowMs - cloud.lastSevereRiskAlertAtMs >= alertCooldownMs)
  ) {
    const alert: SafetyAlert = {
      id: `severe-risk-${nowMs}`,
      paneId: "__global__",
      kind: "severe_internal_risks",
      severity: "critical",
      message: `Detected ${severeCount} severe_internal_risks_agy events within 15m (${latestSevereFile || "antigravity log"}): ${latestSevereSnippet || "review Antigravity logs immediately."}`,
      detectedAt: new Date(nowMs).toISOString(),
    };
    cloud.lastSevereRiskAlertAtMs = nowMs;
    store.addAlert(alert);
    alerts.push(alert);
  }

  if (totalBytesRead > 0) {
    store.save();
  }

  return {
    filesScanned,
    bytesRead: totalBytesRead,
    sirFlashLiteCount5h: effectiveSirCount,
    severeInternalRisksCount15m: severeCount,
    alerts,
  };
}

export function tickAgySafetyMonitor(
  panes: readonly HerdrPane[],
  store: AgyFixpackState = getAgyFixpackState(),
  nowMs: number = Date.now(),
  options: TickSafetyMonitorOptions = {},
): SafetyAlert[] {
  const newAlerts: SafetyAlert[] = [];

  for (const pane of panes) {
    if (pane.agent !== "agy") continue;
    const rt = store.getPane(pane.pane_id);
    if (!rt?.transcriptPath || !existsSync(rt.transcriptPath)) continue;

    const currentTokens = rt.telemetry?.usedTokens ?? 0;
    const prev = store.safetySamples.get(pane.pane_id);
    const sameSession = prev !== undefined && prev.sessionId === rt.sessionId;
    const lastSeenStep = sameSession ? prev.lastSeenStepIndex : -1;
    const timestamps = sameSession
      ? prev.rateLimitTimestamps.filter((ts) => nowMs - ts <= RATE_LIMIT_WINDOW_MS)
      : [];

    let maxStepIndex = lastSeenStep;
    let newRateLimits = 0;

    try {
      const { text } = readBoundedTail(rt.transcriptPath, SAFETY_TAIL_BYTES);
      const steps = parseAgyTranscriptSteps(text);
      for (const step of steps) {
        if (step.stepIndex > maxStepIndex) maxStepIndex = step.stepIndex;
        if (step.stepIndex <= lastSeenStep) continue;
        const errorSignal = step.error ?? (step.type === "SYSTEM_MESSAGE" ? step.content : null);
        if (errorSignal && RATE_LIMIT_RE.test(errorSignal)) {
          // Use the step's own time. On the first look at a session the tail holds history: an untimestamped
          // error there cannot be placed in the 3-minute window and is ignored rather than counted as "now".
          const parsed = step.createdAt ? Date.parse(step.createdAt) : Number.NaN;
          const ts = Number.isFinite(parsed) ? Math.min(parsed, nowMs) : sameSession ? nowMs : null;
          if (ts === null || nowMs - ts > RATE_LIMIT_WINDOW_MS) continue;
          timestamps.push(ts);
          newRateLimits += 1;
        }
      }
    } catch {
      continue;
    }

    const lastRateLimitAlertAtMs = sameSession ? prev.lastRateLimitAlertAtMs ?? null : null;
    let rateLimitAlertAtMs = lastRateLimitAlertAtMs;
    if (
      newRateLimits > 0 &&
      timestamps.length >= 3 &&
      (lastRateLimitAlertAtMs === null || nowMs - lastRateLimitAlertAtMs >= RATE_LIMIT_ALERT_COOLDOWN_MS)
    ) {
      rateLimitAlertAtMs = nowMs;
      const alert: SafetyAlert = {
        id: `429-${pane.pane_id}-${nowMs}`,
        paneId: pane.pane_id,
        kind: "rate_limit_spike",
        severity: "critical",
        message: `Detected ${timestamps.length} rate-limit / 429 errors within the last 3 minutes. Pause background tasks or inspect quota.`,
        detectedAt: new Date(nowMs).toISOString(),
      };
      store.addAlert(alert);
      newAlerts.push(alert);
    }

    if (sameSession && prev.tokens > 0 && currentTokens > prev.tokens) {
      const elapsedSec = Math.max(1, (nowMs - prev.atMs) / 1000);
      const deltaTokens = currentTokens - prev.tokens;
      if (deltaTokens >= 120_000 && elapsedSec <= 60) {
        const alert: SafetyAlert = {
          id: `burn-${pane.pane_id}-${nowMs}`,
          paneId: pane.pane_id,
          kind: "silent_burn",
          severity: "warn",
          message: `Rapid token jump (+${deltaTokens.toLocaleString()} tokens in ${Math.round(elapsedSec)}s). Check for large unpaged tool outputs or runaway loops.`,
          detectedAt: new Date(nowMs).toISOString(),
        };
        store.addAlert(alert);
        newAlerts.push(alert);
      }
    }

    store.safetySamples.set(pane.pane_id, {
      sessionId: rt.sessionId,
      atMs: nowMs,
      tokens: currentTokens,
      rateLimitTimestamps: timestamps.slice(-20),
      lastSeenStepIndex: maxStepIndex,
      lastRateLimitAlertAtMs: rateLimitAlertAtMs,
    });
  }

  if (options.scanCloudLogs !== false) {
    try {
      const scanRes = scanAntigravitySafetyLogs(store, {
        logDirs: options.logDirs,
        sirWarnThreshold: options.sirWarnThreshold,
        sirCriticalThreshold: options.sirCriticalThreshold,
        severeRiskBurstThreshold: options.severeRiskBurstThreshold,
        nowMs,
      });
      newAlerts.push(...scanRes.alerts);
    } catch {
      // Never destabilize monitor on unreadable log dirs
    }
  }

  return newAlerts;
}
