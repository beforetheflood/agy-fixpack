#!/usr/bin/env node
// Zero-dependency responsive statusLine HUD for Google Antigravity CLI (`agy`) via agy-fixpack.
// Reads official Antigravity CLI statusLine JSON from stdin and prints a 1-line or 2-line ANSI HUD.
// Always exits 0 so it never disrupts the TUI.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const CONTEXT_CAP_MIN = 30_000;
const CONTEXT_CAP_MAX = 450_000;
const CONTEXT_CAP_DEFAULT = 400_000;

const ANSI = {
  reset: "\x1B[0m",
  bold: "\x1B[1m",
  dim: "\x1B[2m",
  gray: "\x1B[90m",
  white: "\x1B[37m",
  brightWhite: "\x1B[97m",
  red: "\x1B[31m",
  green: "\x1B[32m",
  brightGreen: "\x1B[92m",
  yellow: "\x1B[33m",
  brightYellow: "\x1B[93m",
  blue: "\x1B[34m",
  brightBlue: "\x1B[94m",
  cyan: "\x1B[36m",
  brightCyan: "\x1B[96m",
  magenta: "\x1B[35m",
};

function parseArg(flag, fallback = "") {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function resolvePluginDir(stateDir) {
  if (!stateDir) return "";
  let clean = String(stateDir).replace(/[\\/]+$/, "");
  try {
    if (existsSync(clean)) {
      clean = (typeof realpathSync.native === "function" ? realpathSync.native(clean) : realpathSync(clean)).replace(/[\\/]+$/, "");
    } else {
      const parent = dirname(clean);
      if (parent && parent !== clean && existsSync(parent)) {
        const realParent = typeof realpathSync.native === "function" ? realpathSync.native(parent) : realpathSync(parent);
        clean = join(realParent, basename(clean));
      }
    }
  } catch {}
  return /^(?:agy-fixpack|agy-fi~\d+)$/i.test(basename(clean)) ? clean : join(clean, "agy-fixpack");
}

function defaultStateDir() {
  const fromArg = parseArg("--state-dir", "");
  if (fromArg) return fromArg;
  if (process.env.AGY_FIXPACK_STATE_DIR) return process.env.AGY_FIXPACK_STATE_DIR;
  return join(homedir(), ".local", "state", "agy-fixpack");
}

function readStdinJson() {
  return new Promise((resolvePromise) => {
    let data = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { process.stdin.pause(); } catch {}
      try { process.stdin.unref?.(); } catch {}
      try { process.stdin.destroy?.(); } catch {}
      resolvePromise(data);
    };
    const timer = setTimeout(finish, 800);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      const trimmed = data.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try { JSON.parse(trimmed); finish(); } catch {}
      }
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

export function stripAnsi(text) {
  return String(text || "").replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function clampCap(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return CONTEXT_CAP_DEFAULT;
  return Math.max(CONTEXT_CAP_MIN, Math.min(CONTEXT_CAP_MAX, Math.round(n)));
}

export function formatCompactTokens(tokens) {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  return String(Math.round(tokens));
}

export function formatDurationShort(totalSeconds) {
  if (typeof totalSeconds !== "number" || !Number.isFinite(totalSeconds) || totalSeconds <= 0) return "<1m";
  const sec = Math.floor(totalSeconds);
  const days = Math.floor(sec / 86_400);
  const hours = Math.floor((sec % 86_400) / 3_600);
  const mins = Math.floor((sec % 3_600) / 60);
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  if (mins > 0) return `${mins}m`;
  return "<1m";
}

function localDateKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function numField(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

/**
 * Atomic tmp+rename write. On Windows the rename fails with EPERM/EBUSY while another process has the target
 * open; `beforeRetry` lets the caller rebuild the value from a fresh read before the next attempt.
 */
function writeJsonAtomicSafe(filePath, value, opts = {}) {
  const attempts = opts.attempts ?? 5;
  let current = value;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", "utf8");
      (opts.rename ?? renameSync)(tmp, filePath);
      return current;
    } catch (err) {
      try { rmSync(tmp, { force: true }); } catch {}
      if (!TRANSIENT_FS_CODES.has(err?.code) || attempt === attempts - 1) return null;
      sleepSync(5 + Math.floor(Math.random() * 20));
      if (typeof opts.beforeRetry === "function") current = opts.beforeRetry() ?? current;
    }
  }
  return null;
}

function normalizeModelLabel(model) {
  if (!model) return "agy";
  if (typeof model === "string") return model.trim() || "agy";
  if (typeof model === "object") {
    const base = String(model.display_name || model.displayName || model.name || model.id || "agy").trim();
    const effort = String(model.effort || model.reasoning_effort || model.reasoningEffort || "").trim();
    if (effort && !base.toLowerCase().includes(`(${effort.toLowerCase()})`)) {
      return `${base} (${effort})`;
    }
    return base || "agy";
  }
  return "agy";
}

function shortenModelLabel(label, compact) {
  if (!compact) return label;
  return label
    .replace(/^Gemini\s+/i, "G")
    .replace(/\s*\(Medium\)/i, "·M")
    .replace(/\s*\(High\)/i, "·H")
    .replace(/\s*\(Low\)/i, "·L")
    .replace(/\s*\(XHigh\)/i, "·XH")
    .replace(/\s*\(Max\)/i, "·Max")
    .replace(/\s*\(medium\)/i, "·M")
    .replace(/\s*\(high\)/i, "·H")
    .replace(/\s*\(low\)/i, "·L");
}

function extractContextMetrics(payload) {
  const cw = (payload?.context_window && typeof payload.context_window === "object")
    ? payload.context_window
    : (payload?.contextWindow && typeof payload.contextWindow === "object")
      ? payload.contextWindow
      : {};
  const cur = (cw.current_usage && typeof cw.current_usage === "object")
    ? cw.current_usage
    : (cw.currentUsage && typeof cw.currentUsage === "object")
      ? cw.currentUsage
      : {};

  const nativeWindowSize = numField(cw, ["context_window_size", "contextWindowSize", "max_tokens", "maxTokens"]) ?? 500_000;
  const curInput = numField(cur, ["input_tokens", "inputTokens", "prompt_tokens"]) ?? 0;
  const curCacheRead = numField(cur, ["cache_read_input_tokens", "cache_read_tokens", "cacheReadInputTokens", "cacheReadTokens"]) ?? 0;
  const curCacheCreate = numField(cur, ["cache_creation_input_tokens", "cache_creation_tokens", "cacheCreationInputTokens", "cacheCreationTokens"]) ?? 0;
  const curOutput = numField(cur, ["output_tokens", "outputTokens"]) ?? 0;

  const totalInput = numField(cw, ["total_input_tokens", "totalInputTokens"]) ?? numField(payload, ["total_input_tokens", "input_tokens"]) ?? curInput;
  const totalOutput = numField(cw, ["total_output_tokens", "totalOutputTokens"]) ?? numField(payload, ["total_output_tokens", "output_tokens"]) ?? curOutput;
  const totalCacheRead =
    numField(cw, ["total_cache_read_tokens", "cache_read_tokens", "cache_read_input_tokens"]) ?? curCacheRead;
  const totalCacheCreate =
    numField(cw, ["total_cache_creation_tokens", "cache_creation_tokens", "cache_creation_input_tokens"]) ?? curCacheCreate;

  let usedTokens = numField(cw, ["used_tokens", "usedTokens"]) ?? numField(payload, ["used_tokens", "context_tokens", "contextTokens"]);
  if (usedTokens === null) {
    const fromCurrent = curInput + curCacheRead + curCacheCreate;
    if (fromCurrent > 0) {
      usedTokens = fromCurrent;
    } else {
      const usedPct = numField(cw, ["used_percentage", "usedPercentage"]);
      if (usedPct !== null && nativeWindowSize > 0) {
        usedTokens = Math.round((usedPct / 100) * nativeWindowSize);
      } else {
        usedTokens = totalInput;
      }
    }
  }

  // Session cache hit rate: prefer current turn breakdown, fall back to session totals
  const curCacheDenom = curInput + curCacheRead + curCacheCreate;
  let sessionCacheHitRate = null;
  if (curCacheDenom > 0 && curCacheRead >= 0) {
    sessionCacheHitRate = curCacheRead / curCacheDenom;
  } else {
    const totDenom = totalInput + totalCacheRead + totalCacheCreate;
    if (totDenom > 0 && totalCacheRead > 0) {
      sessionCacheHitRate = totalCacheRead / totDenom;
    }
  }

  return {
    usedTokens: Math.max(0, Math.round(usedTokens ?? 0)),
    nativeWindowSize,
    totalInput: Math.max(0, Math.round(totalInput)),
    totalOutput: Math.max(0, Math.round(totalOutput)),
    totalCacheRead: Math.max(0, Math.round(totalCacheRead)),
    totalCacheCreate: Math.max(0, Math.round(totalCacheCreate)),
    sessionCacheHitRate,
  };
}

function parseQuotaBucketMeta(rawKey, entry) {
  const raw = String(entry?.label || entry?.name || rawKey || "").trim();
  const lower = raw.toLowerCase();

  let pool = "";
  let poolGroup = "other";
  if (/(?:^|[-_\s])(?:gemini|gem)(?:[-_\s]|$)/.test(lower)) {
    pool = "Gem";
    poolGroup = "gemini";
  } else if (/(?:^|[-_\s])(?:3p|third[_-]?party)(?:[-_\s]|$)/.test(lower)) {
    pool = "3P";
    poolGroup = "3p";
  } else if (/(?:^|[-_\s])claude(?:[-_\s]|$)/.test(lower)) {
    pool = "Claude";
    poolGroup = "3p";
  } else if (/(?:^|[-_\s])(?:gpt|openai)(?:[-_\s]|$)/.test(lower)) {
    pool = "GPT";
    poolGroup = "3p";
  } else if (/(?:^|[-_\s])flash(?:[-_\s]|$)/.test(lower)) {
    pool = "Flash";
    poolGroup = "gemini";
  } else if (/(?:^|[-_\s])pro(?:[-_\s]|$)/.test(lower)) {
    pool = "Pro";
    poolGroup = "gemini";
  }

  let win = "";
  if (/(?:^|[-_\s])(?:5h|5_?hr?s?|five_?hour|short_?window|rolling_?5h)(?:[-_\s]|$)/.test(lower) || lower.includes("5h") || lower.includes("five_hour")) {
    win = "5h";
  } else if (/(?:^|[-_\s])(?:7d|wk|week|weekly|seven_?day|rolling_?7d)(?:[-_\s]|$)/.test(lower) || lower.includes("week") || lower.includes("7d") || lower.includes("seven_day")) {
    win = "wk";
  } else if (/(?:^|[-_\s])(?:24h|1d|day|daily)(?:[-_\s]|$)/.test(lower)) {
    win = "24h";
  }

  let label;
  if (pool && win) label = `${pool}-${win}`;
  else if (win) label = win;
  else if (pool) label = pool;
  else label = raw.length > 12 ? raw.slice(0, 12) : raw || "q";

  return { label, poolGroup, win };
}

function detectModelQuotaPool(modelLabel) {
  const m = String(modelLabel || "").toLowerCase();
  if (!m) return null;
  if (m.includes("gemini")) return "gemini";
  if (m.includes("claude") || m.includes("sonnet") || m.includes("opus") || m.includes("haiku") || m.includes("gpt") || m.includes("o1") || m.includes("o3") || m.includes("o4")) {
    return "3p";
  }
  return null;
}

function extractQuotaResetSec(entry, nowMs) {
  const direct = numField(entry, ["reset_in_seconds", "resetInSeconds", "resets_in_seconds", "resetsInSeconds"]);
  if (direct !== null) return direct;
  const iso = entry?.reset_time || entry?.resetTime || entry?.resets_at || entry?.resetsAt;
  if (typeof iso === "string" && iso.trim()) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.round((parsed - nowMs) / 1000));
    }
  }
  return null;
}

/**
 * Formats Antigravity CLI `quota` buckets dynamically into a compact string, preserving pool prefixes
 * (`gemini-5h` -> `Gem-5h`, `3p-5h` -> `3P-5h`) and prioritizing the active model's pool first.
 */
export function formatQuotaSummary(quota, opts = {}) {
  if (!quota || typeof quota !== "object") return "";
  const nowMs = opts.nowMs ?? Date.now();
  const compact = Boolean(opts.compact);
  const maxBuckets = opts.maxBuckets ?? (compact ? 2 : 4);
  const activePool = detectModelQuotaPool(opts.modelLabel);

  const colorize = Boolean(opts.colorize);
  const sep = colorize ? ` ${ANSI.gray}·${ANSI.reset} ` : " · ";

  const source = Array.isArray(quota)
    ? quota
    : Array.isArray(quota.buckets)
      ? quota.buckets
      : null;
  const pairs = source
    ? source.map((entry, idx) => [String(entry?.id || entry?.bucket || entry?.label || `b${idx + 1}`), entry])
    : Object.entries(quota);

  const items = [];
  for (let idx = 0; idx < pairs.length; idx += 1) {
    const [key, entry] = pairs[idx];
    if (!entry || typeof entry !== "object") continue;
    if (entry.disabled === true) continue;

    let pct = null;
    const frac = numField(entry, ["remaining_fraction", "remainingFraction"]);
    if (frac !== null) {
      pct = Math.round(Math.max(0, Math.min(1, frac)) * 100);
    } else {
      const p = numField(entry, ["remaining_percentage", "remainingPercentage"]);
      if (p !== null) pct = Math.round(Math.max(0, Math.min(100, p)));
    }
    const amt = numField(entry, ["remaining_amount", "remainingAmount"]);
    if (pct === null && amt === null) continue;

    const meta = parseQuotaBucketMeta(key, entry);
    const valStr = pct !== null ? `${pct}%` : formatCompactTokens(amt);
    const resetSec = extractQuotaResetSec(entry, nowMs);
    const resetStr = !compact && resetSec !== null && resetSec > 0 ? ` (${formatDurationShort(resetSec)})` : "";
    const isActivePool = Boolean(activePool && meta.poolGroup === activePool);
    const priority = isActivePool ? 0 : meta.poolGroup === "other" ? 1 : 2;

    let text;
    if (colorize) {
      const lblColor = isActivePool ? ANSI.cyan : ANSI.white;
      const pctColor =
        pct === null
          ? ANSI.brightWhite
          : pct < 20
            ? `${ANSI.bold}${ANSI.red}`
            : pct < 50
              ? ANSI.yellow
              : ANSI.green;
      const styledReset = resetStr ? `${ANSI.white}${resetStr}${ANSI.reset}` : "";
      text = `${lblColor}${meta.label}${ANSI.reset} ${pctColor}${valStr}${ANSI.reset}${styledReset}`;
    } else {
      text = `${meta.label} ${valStr}${resetStr}`;
    }
    items.push({ text, priority, idx });
  }

  items.sort((a, b) => a.priority - b.priority || a.idx - b.idx);
  return items.slice(0, maxBuckets).map((it) => it.text).join(sep);
}

function isActiveAgentState(agentState) {
  const s = String(agentState || "").toLowerCase();
  return s === "working" || s === "tool_use" || s === "streaming" || s === "thinking" || s === "running";
}

const DAILY_FIELDS = [
  ["totalInput", "contribInput"],
  ["totalOutput", "contribOutput"],
  ["totalCacheRead", "contribCacheRead"],
  ["totalCacheCreate", "contribCacheCreate"],
];
const DAILY_MAX_CONVERSATIONS = 200;
const DAILY_PRUNE_TO = 150;

function nonNegNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Normalises a daily file into the per-conversation layout: each conversation entry owns its watermarks
 * (`last*`) and the tokens it added today (`contrib*`) together, and day totals are `base + sum(contrib)`.
 * A lost concurrent write therefore reverts one conversation's watermark and contribution as a pair, and
 * that pane's next refresh re-adds exactly the missing delta: no lost and no double-counted tokens.
 */
function normalizeDailyState(raw, today) {
  const base = { totalInput: 0, totalOutput: 0, totalCacheRead: 0, totalCacheCreate: 0 };
  if (!raw || raw.date !== today || !raw.conversations || typeof raw.conversations !== "object") {
    return { version: 2, date: today, base, conversations: {} };
  }
  // Older files kept only running totals; carry them over as an unattributed base.
  const src = raw.version === 2 && raw.base && typeof raw.base === "object" ? raw.base : raw;
  for (const [totalKey] of DAILY_FIELDS) base[totalKey] = nonNegNum(src[totalKey]);
  const conversations = {};
  for (const [id, entry] of Object.entries(raw.conversations)) {
    if (entry && typeof entry === "object") conversations[id] = raw.version === 2 ? { ...entry } : { ...entry, contribInput: 0, contribOutput: 0, contribCacheRead: 0, contribCacheCreate: 0 };
  }
  return { version: 2, date: today, base, conversations };
}

function contribSum(entry) {
  return DAILY_FIELDS.reduce((acc, [, k]) => acc + nonNegNum(entry?.[k]), 0);
}

/** Folds the oldest conversations into `base` when too many accumulate in one day, then derives totals. */
function finalizeDailyState(state, keepId) {
  const ids = Object.keys(state.conversations);
  if (ids.length > DAILY_MAX_CONVERSATIONS) {
    for (const id of ids.slice(0, ids.length - DAILY_PRUNE_TO)) {
      if (id === keepId) continue;
      for (const [totalKey, contribKey] of DAILY_FIELDS) state.base[totalKey] += nonNegNum(state.conversations[id]?.[contribKey]);
      delete state.conversations[id];
    }
  }
  const out = { ...state };
  for (const [totalKey, contribKey] of DAILY_FIELDS) {
    out[totalKey] = Object.values(state.conversations).reduce((acc, e) => acc + nonNegNum(e?.[contribKey]), state.base[totalKey]);
  }
  return out;
}

/** Re-reads the daily file and replaces only this conversation's entry (the most advanced one wins). */
function mergeDailyEntry(dailyFile, today, convId, entry) {
  const fresh = normalizeDailyState(readJsonSafe(dailyFile), today);
  const existing = fresh.conversations[convId];
  if (!existing || contribSum(entry) >= contribSum(existing)) fresh.conversations[convId] = entry;
  return finalizeDailyState(fresh, convId);
}

/**
 * Updates `<stateDir>/agy-fixpack/statusline-daily.json` monotonically per conversation_id
 * so 300ms TUI refreshes never double-count daily tokens or cache hits, while tracking live/last-turn TPS.
 * Several panes may refresh concurrently: each writes only its own conversation entry merged into a fresh
 * read, and transient Windows rename errors are retried.
 */
export function updateDailyStats(payload, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const stateDir = opts.stateDir ?? "";
  const today = localDateKey(nowMs);
  const metrics = opts.metrics ?? extractContextMetrics(payload);
  const convId = String(payload?.conversation_id || payload?.conversationId || payload?.session_id || payload?.sessionId || "default");
  const agentState = String(payload?.agent_state || payload?.agentState || "idle").toLowerCase();

  const pluginDir = resolvePluginDir(stateDir);
  const dailyFile = pluginDir ? join(pluginDir, "statusline-daily.json") : "";
  const raw = opts.dailyState ?? (dailyFile ? readJsonSafe(dailyFile) : null);

  const state = normalizeDailyState(raw, today);

  const prev = state.conversations[convId] && typeof state.conversations[convId] === "object"
    ? { ...state.conversations[convId] }
    : {
        lastInput: 0,
        lastOutput: 0,
        lastCacheRead: 0,
        lastCacheCreate: 0,
        turnStartMs: null,
        turnStartOutput: 0,
        lastTps: null,
        lastAgentState: "idle",
      };
  for (const [key] of [["lastInput"], ["lastOutput"], ["lastCacheRead"], ["lastCacheCreate"]]) prev[key] = nonNegNum(prev[key]);

  // Monotonic deltas: if current < last (e.g., /clear or new counter), treat current as fresh delta only when > 0
  const dInput = metrics.totalInput >= prev.lastInput ? metrics.totalInput - prev.lastInput : metrics.totalInput;
  const dOutput = metrics.totalOutput >= prev.lastOutput ? metrics.totalOutput - prev.lastOutput : metrics.totalOutput;
  const dCacheRead = metrics.totalCacheRead >= prev.lastCacheRead ? metrics.totalCacheRead - prev.lastCacheRead : metrics.totalCacheRead;
  const dCacheCreate = metrics.totalCacheCreate >= prev.lastCacheCreate ? metrics.totalCacheCreate - prev.lastCacheCreate : metrics.totalCacheCreate;

  prev.contribInput = nonNegNum(prev.contribInput) + Math.max(0, dInput);
  prev.contribOutput = nonNegNum(prev.contribOutput) + Math.max(0, dOutput);
  prev.contribCacheRead = nonNegNum(prev.contribCacheRead) + Math.max(0, dCacheRead);
  prev.contribCacheCreate = nonNegNum(prev.contribCacheCreate) + Math.max(0, dCacheCreate);
  // TPS computation across agent_state transitions and output_tokens deltas
  const wasActive = isActiveAgentState(prev.lastAgentState);
  const nowActive = isActiveAgentState(agentState);
  let tps = typeof prev.lastTps === "number" && Number.isFinite(prev.lastTps) ? prev.lastTps : null;

  if (nowActive && !wasActive) {
    prev.turnStartMs = nowMs;
    prev.turnStartOutput = metrics.totalOutput;
  } else if (nowActive && prev.turnStartMs === null) {
    prev.turnStartMs = nowMs;
    prev.turnStartOutput = metrics.totalOutput;
  }

  if (prev.turnStartMs !== null && dOutput > 0 && metrics.totalOutput > prev.turnStartOutput) {
    const elapsedSec = (nowMs - prev.turnStartMs) / 1000;
    if (elapsedSec >= 0.2) {
      tps = Math.round(((metrics.totalOutput - prev.turnStartOutput) / elapsedSec) * 10) / 10;
      prev.lastTps = tps;
    }
  } else if (tps === null && metrics.totalOutput > 0) {
    const apiMs = numField(payload?.cost, ["total_api_duration_ms", "totalApiDurationMs"]);
    if (apiMs && apiMs >= 200) {
      tps = Math.round((metrics.totalOutput / (apiMs / 1000)) * 10) / 10;
      prev.lastTps = tps;
    }
  }

  if (!nowActive && wasActive) {
    // Freeze turn timer; keep prev.lastTps visible while idle
    prev.turnStartMs = null;
    prev.turnStartOutput = metrics.totalOutput;
  }

  prev.lastInput = metrics.totalInput;
  prev.lastOutput = metrics.totalOutput;
  prev.lastCacheRead = metrics.totalCacheRead;
  prev.lastCacheCreate = metrics.totalCacheCreate;
  prev.lastAgentState = agentState;
  state.conversations[convId] = prev;

  const changed =
    !raw ||
    raw.date !== today ||
    dInput > 0 ||
    dOutput > 0 ||
    dCacheRead > 0 ||
    dCacheCreate > 0 ||
    wasActive !== nowActive ||
    prev.lastTps !== (raw?.conversations?.[convId]?.lastTps ?? null);

  let finalState = finalizeDailyState(state, convId);
  if (dailyFile && changed && opts.persist !== false) {
    // Merge into a fresh read right before writing (and again before each retry) so a concurrent pane's
    // entry is never overwritten with the stale copy read at the start of this refresh.
    const merge = () => mergeDailyEntry(dailyFile, today, convId, prev);
    const written = writeJsonAtomicSafe(dailyFile, opts.dailyState ? finalState : merge(), {
      beforeRetry: merge,
      rename: opts.renameImpl,
    });
    if (written) finalState = written;
  }

  const todayTotalTokens = finalState.totalInput + finalState.totalOutput + finalState.totalCacheRead + finalState.totalCacheCreate;
  const cacheDenom = finalState.totalInput + finalState.totalCacheRead + finalState.totalCacheCreate;
  const todayCacheHitRate = cacheDenom > 0 && finalState.totalCacheRead > 0 ? finalState.totalCacheRead / cacheDenom : null;

  return {
    date: today,
    todayTotalTokens,
    todayCacheHitRate,
    tps,
    state: finalState,
  };
}

function loadFixpackRuntimeContext(stateDir, payload) {
  const pluginDir = resolvePluginDir(stateDir);
  const cfgPath = pluginDir ? join(pluginDir, "config.json") : "";
  const statePath = pluginDir ? join(pluginDir, "state.json") : "";
  const cfg = readJsonSafe(cfgPath) || {};
  const st = readJsonSafe(statePath) || {};

  const slCfg = (cfg.statusline && typeof cfg.statusline === "object") ? cfg.statusline : {};
  const preset = slCfg.preset === "compact" || slCfg.preset === "full" ? slCfg.preset : "balanced";
  // The compaction threshold agy-fixpack hands agy (AGY_CLI_AUTO_COMPACT_OVERRIDE). When the feature is off agy
  // compacts at its own default, so the bar uses agy's context window instead.
  const manifest = pluginDir ? readJsonSafe(join(pluginDir, "installed-manifest.json")) : null;
  const compactionOn = cfg.autoCompact !== false && manifest?.selections?.moduleA?.contextCompaction400k !== false;
  const contextCap = compactionOn ? clampCap(typeof cfg.contextCap === "number" ? cfg.contextCap : CONTEXT_CAP_DEFAULT) : null;

  // Tier-2 liveness: the daemon writes a heartbeat into state.json after every tick.
  const hb = st.daemon && typeof st.daemon === "object" ? st.daemon : null;
  const nowMs = Date.now();
  let daemonAlive = false;
  if (hb && typeof hb.pid === "number" && typeof hb.heartbeatAtMs === "number") {
    const interval = typeof hb.intervalMs === "number" && hb.intervalMs > 0 ? hb.intervalMs : 15_000;
    const fresh = nowMs - hb.heartbeatAtMs <= Math.max(3 * interval, 60_000);
    let pidAlive = false;
    try { process.kill(hb.pid, 0); pidAlive = true; } catch (e) { pidAlive = e && e.code === "EPERM"; }
    daemonAlive = fresh && pidAlive;
  }

  // Look up this pane's runtime by herdr pane env, then by conversation id (persisted sessionId / segment history).
  let paneRuntime = null;
  const convId = payload?.conversation_id || payload?.conversationId || payload?.session_id || payload?.sessionId || null;
  const envPaneId = process.env.HC_TERMINAL_ID || process.env.HERDR_PANE_ID || process.env.HERDR_TERMINAL_ID || null;
  const panesObj = st.panes && typeof st.panes === "object" ? st.panes : {};
  if (envPaneId && panesObj[envPaneId]) {
    paneRuntime = panesObj[envPaneId];
  } else if (convId) {
    for (const p of Object.values(panesObj)) {
      if (!p || typeof p !== "object") continue;
      const segIds = Array.isArray(p.segments) ? p.segments.map((s) => s && s.sessionId) : [];
      if (p.sessionId === convId || segIds.includes(convId)) {
        paneRuntime = p;
        break;
      }
    }
  }
  const tier2Configured = Boolean(cfg.keepalive?.enabled) || cfg.autoCompact !== false && Boolean(st.panes && Object.keys(panesObj).length > 0) || Boolean(hb);

  return {
    contextCap,
    statusline: {
      enabled: slCfg.enabled !== false,
      preset,
      stackWithDefault: Boolean(slCfg.stackWithDefault),
      showTps: slCfg.showTps !== false,
      showDailyStats: slCfg.showDailyStats !== false,
      showQuota: slCfg.showQuota !== false,
      showTier2Status: slCfg.showTier2Status !== false,
    },
    keepaliveEnabled: Boolean(cfg.keepalive?.enabled),
    paneRuntime: daemonAlive ? paneRuntime : null,
    daemonAlive,
    tier2Configured,
    herdrPaneId: envPaneId,
  };
}

function renderProgressBar(usedTokens, capTokens, width, colorize) {
  const ratio = capTokens > 0 ? Math.max(0, usedTokens / capTokens) : 0;
  const pct = Math.round(ratio * 100);
  const filled = Math.max(0, Math.min(width, Math.round(Math.min(1, ratio) * width)));
  const bar = `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
  const pctStr = `${pct}%`;
  const usedStr = `${formatCompactTokens(usedTokens)}/${formatCompactTokens(capTokens)}`;

  if (!colorize) {
    return `[${bar}] ${usedStr} (${pctStr})`;
  }
  const color = pct >= 90 ? ANSI.red : pct >= 70 ? ANSI.yellow : ANSI.green;
  return `${color}${bar}${ANSI.reset} ${color}${usedStr}${ANSI.reset} ${ANSI.white}(${pctStr})${ANSI.reset}`;
}

function extractSubagentAndTaskBadge(payload) {
  const parts = [];
  const sub = payload?.subagents;
  let subCount = 0;
  if (typeof sub === "number" && sub > 0) subCount = sub;
  else if (Array.isArray(sub)) subCount = sub.length;
  else if (sub && typeof sub === "object") {
    subCount = numField(sub, ["active", "running", "count", "total"]) ?? 0;
  }
  if (subCount > 0) parts.push(`sub:${subCount}`);

  const tasks = numField(payload, ["task_count", "taskCount"]);
  if (tasks !== null && tasks > 0) parts.push(`tasks:${tasks}`);
  return parts.join(" ");
}

function formatTier2Badge(runtimeCtx, compact, colorize = false) {
  const pr = runtimeCtx.paneRuntime;
  const style = (text, color) => (colorize ? `${color}${text}${ANSI.reset}` : text);
  if (!pr) {
    if (!runtimeCtx.tier2Configured) return "";
    if (!runtimeCtx.daemonAlive) {
      return compact ? style("T2:off", ANSI.gray) : `${style("Tier2:", ANSI.brightBlue)} ${style("offline", ANSI.gray)}`;
    }
    // In a herdr pane the daemon takes the pane over on its next tick (every agy pane in herdr is managed); until then
    // say so instead of claiming it never will. agy redraws the status line only on new events, so this text can stay
    // on an idle prompt for a while.
    if (runtimeCtx.herdrPaneId) {
      return compact ? style("T2:…", ANSI.gray) : `${style("Tier2:", ANSI.brightBlue)} ${style("syncing…", ANSI.gray)}`;
    }
    // Daemon is running but this agy is not in a herdr pane (started without the Tier-2 wrapper).
    return compact ? style("T2:-", ANSI.yellow) : `${style("Tier2:", ANSI.brightBlue)} ${style("not managing this pane", ANSI.yellow)}`;
  }
  const pieces = [];

  const ka = pr.keepalive && typeof pr.keepalive === "object" ? pr.keepalive : null;
  if (ka) {
    if (ka.inactiveReason === "busy") {
      // A turn (or a long synchronous tool) is running: a ping would only queue behind it and interrupt the task.
      pieces.push(style("KA paused(busy)", ANSI.yellow));
    } else if (ka.inactiveReason === "model") {
      pieces.push(style("KA n/a(model)", ANSI.gray));
    } else if (ka.inactiveReason === "min-tokens") {
      pieces.push(style("KA <min", ANSI.gray));
    } else if (ka.inactiveReason === "max-pings") {
      pieces.push(style("KA max", ANSI.gray));
    } else if (ka.inactiveReason === "compacted") {
      // Compacted with no model reply since: nothing to keep warm or compact until the next turn.
      pieces.push(style("KA done(compacted)", ANSI.gray));
    } else if (ka.abortedByCold120s) {
      pieces.push(style("KA off(cold)", ANSI.red));
    } else if (ka.downgradedTo120s) {
      pieces.push(style("KA 120s", ANSI.yellow));
    } else if (typeof ka.currentIntervalSec === "number" && ka.currentIntervalSec > 0) {
      pieces.push(style(`KA ${ka.currentIntervalSec}s`, ANSI.green));
    } else if (ka.enabled !== false && (ka.enabled === true || runtimeCtx.keepaliveEnabled)) {
      pieces.push(style("KA on", ANSI.green));
    } else {
      pieces.push(style("KA off", ANSI.gray));
    }
  }
  if (pieces.length === 0) pieces.push(style("on", ANSI.green));
  const joiner = colorize ? ` ${ANSI.gray}·${ANSI.reset} ` : " · ";
  return compact ? pieces.join(colorize ? `${ANSI.gray}·${ANSI.reset}` : "·") : `${style("Tier2:", ANSI.brightBlue)} ${pieces.join(joiner)}`;
}

// Code point ranges rendered in two terminal cells (East Asian Wide/Fullwidth and emoji presentation).
const WIDE_RANGES = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1],
  [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b],
  [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x2e80, 0x303e],
  [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3],
  [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x16fe0, 0x16fe4],
  [0x17000, 0x18aff], [0x1b000, 0x1b2ff], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf], [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a], [0x1f200, 0x1f251], [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f7e0, 0x1f7eb],
  [0x1f90c, 0x1f9ff], [0x1fa70, 0x1faff], [0x20000, 0x2fffd], [0x30000, 0x3fffd],
];
// Combining marks, zero-width / format characters, variation selectors and emoji skin-tone modifiers.
const ZERO_WIDTH_RANGES = [
  [0x0300, 0x036f], [0x0483, 0x0489], [0x0591, 0x05bd], [0x0610, 0x061a], [0x064b, 0x065f], [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2064], [0x20d0, 0x20ff], [0x3099, 0x309a],
  [0xfe00, 0xfe0f], [0xfe20, 0xfe2f], [0xfeff, 0xfeff], [0x1f3fb, 0x1f3ff], [0xe0000, 0xe007f], [0xe0100, 0xe01ef],
];

function inRanges(cp, ranges) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < ranges[mid][0]) hi = mid - 1;
    else if (cp > ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Terminal cell width of one code point (0, 1 or 2). */
export function codePointWidth(cp) {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp < 0x300) return 1;
  if (inRanges(cp, ZERO_WIDTH_RANGES)) return 0;
  return inRanges(cp, WIDE_RANGES) ? 2 : 1;
}

/** Visible terminal width of `text`, ignoring ANSI escape sequences. */
export function visibleWidth(text) {
  let w = 0;
  for (const ch of stripAnsi(text)) w += codePointWidth(ch.codePointAt(0));
  return w;
}

const ANSI_SEQ_RE = /^\x1B\[[0-9;?]*[ -/]*[@-~]/;

export function truncateVisible(line, maxWidth) {
  if (!maxWidth || maxWidth <= 0) return line;
  if (visibleWidth(line) <= maxWidth) return line;
  const target = maxWidth > 1 ? maxWidth - 1 : maxWidth;
  let visible = 0;
  let out = "";
  let hasAnsi = false;
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\x1B") {
      const m = ANSI_SEQ_RE.exec(line.slice(i, i + 32));
      if (m) {
        out += m[0];
        hasAnsi = true;
        i += m[0].length;
        continue;
      }
    }
    // Iterate by code point so surrogate pairs (emoji, CJK extension planes) are never split.
    const cp = line.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const w = codePointWidth(cp);
    if (visible + w > target) break;
    out += ch;
    visible += w;
    i += ch.length;
  }
  const suffix = maxWidth > 1 ? "…" : "";
  return hasAnsi ? `${out}${ANSI.reset}${suffix}` : `${out}${suffix}`;
}

/**
 * Pure responsive statusLine formatter supporting 3 terminal width tiers (`>=110`, `80-109`, `<80`)
 * and 3 presets (`compact`, `balanced`, `full`), respecting `NO_COLOR`.
 */
export function formatStatusLine(payload, opts = {}) {
  const safePayload = payload && typeof payload === "object" ? payload : {};
  const stateDir = opts.stateDir ?? "";
  const nowMs = opts.nowMs ?? Date.now();
  const runtimeCtx = opts.runtimeCtx ?? loadFixpackRuntimeContext(stateDir, safePayload);
  const sl = { ...runtimeCtx.statusline, ...(opts.statuslineOverrides || {}) };
  const metricsForCap = opts.metrics ?? extractContextMetrics(safePayload);
  const customCap = opts.contextCap ?? runtimeCtx.contextCap;
  const nativeCap = metricsForCap.nativeWindowSize;
  const contextCap = typeof customCap === "number" ? Math.min(clampCap(customCap), nativeCap || Infinity) : nativeCap;

  const noColor = Boolean(
    opts.noColor ?? (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== ""),
  );
  const colorize = !noColor;

  if (sl.enabled === false) return "";

  // agy sends `terminal_width` (omitted when unknown); only then fall back to COLUMNS / the tty size.
  const payloadWidth = numField(safePayload, ["terminal_width", "terminalWidth"]);
  const envColumns = Number.parseInt(String((opts.env ?? process.env).COLUMNS ?? ""), 10);
  const rawWidth =
    (payloadWidth && payloadWidth > 0 ? payloadWidth : null) ??
    opts.terminalWidth ??
    (Number.isFinite(envColumns) && envColumns > 0 ? envColumns : null) ??
    process.stdout.columns ??
    120;
  const width = Math.max(40, Math.floor(rawWidth));

  const metrics = extractContextMetrics(safePayload);
  const daily = opts.daily ?? updateDailyStats(safePayload, { stateDir, nowMs, metrics, persist: opts.persist });

  const isNarrow = width < 80 || sl.preset === "compact";
  const isMid = !isNarrow && width < 110;
  const isWide = !isNarrow && width >= 110;

  const modelRaw = normalizeModelLabel(safePayload.model);
  const modelText = shortenModelLabel(modelRaw, isNarrow || isMid);
  const styledModel = colorize ? `${ANSI.bold}${ANSI.brightCyan}${modelText}${ANSI.reset}` : modelText;

  const barWidth = isNarrow ? 6 : isMid ? 8 : 10;
  const barText = renderProgressBar(metrics.usedTokens, contextCap, barWidth, colorize);

  const sessionCacheVal = metrics.sessionCacheHitRate !== null ? Math.round(metrics.sessionCacheHitRate * 100) : null;
  const todayCacheVal = daily.todayCacheHitRate !== null ? Math.round(daily.todayCacheHitRate * 100) : null;
  const sessionCachePct = sessionCacheVal !== null ? `${sessionCacheVal}%` : null;
  const todayCachePct = todayCacheVal !== null ? `${todayCacheVal}%` : null;
  const stylePct = (val, text) => {
    if (!colorize || val === null) return text;
    const c = val >= 75 ? ANSI.green : val >= 40 ? ANSI.yellow : ANSI.red;
    return `${c}${text}${ANSI.reset}`;
  };
  const tpsText = sl.showTps && daily.tps !== null && daily.tps > 0 ? `${daily.tps.toFixed(daily.tps >= 100 ? 0 : 1)} tok/s` : "";

  const agentState = String(safePayload.agent_state || safePayload.agentState || "").trim();
  const stateBadge =
    agentState && agentState !== "idle"
      ? (colorize ? `${ANSI.bold}${ANSI.magenta}${agentState}${ANSI.reset}` : agentState)
      : "";
  const extraBadge = extractSubagentAndTaskBadge(safePayload);
  const quotaCompact = sl.showQuota
    ? formatQuotaSummary(safePayload.quota, { nowMs, compact: true, maxBuckets: 1, modelLabel: modelRaw, colorize })
    : "";
  const quotaFull = sl.showQuota
    ? formatQuotaSummary(safePayload.quota, { nowMs, compact: isMid, maxBuckets: isMid ? 2 : 4, modelLabel: modelRaw, colorize })
    : "";
  const tier2Text = sl.showTier2Status ? formatTier2Badge(runtimeCtx, isMid || isNarrow, colorize) : "";

  const sep = colorize ? ` ${ANSI.gray}·${ANSI.reset} ` : " · ";

  // Tier 3 (<80 cols or compact preset): single crisp line
  if (isNarrow) {
    const segs = [styledModel, barText];
    if (sessionCachePct) {
      segs.push(colorize ? `${stylePct(sessionCacheVal, sessionCachePct)} ${ANSI.white}cache${ANSI.reset}` : `${sessionCachePct} cache`);
    }
    if (tpsText && width >= 65) segs.push(colorize ? `${ANSI.brightCyan}${tpsText}${ANSI.reset}` : tpsText);
    if (quotaCompact) segs.push(quotaCompact);
    if (tier2Text && width >= 72) segs.push(tier2Text);
    return truncateVisible(segs.join(sep), width);
  }

  // Row 1 (primary high-contrast): Model · Context Bar · State/Subagents · TPS
  const row1Segs = [styledModel, barText];
  if (stateBadge) row1Segs.push(stateBadge);
  if (extraBadge) row1Segs.push(colorize ? `${ANSI.white}${extraBadge}${ANSI.reset}` : extraBadge);
  if (tpsText) row1Segs.push(colorize ? `${ANSI.brightCyan}${tpsText}${ANSI.reset}` : tpsText);
  const row1 = truncateVisible(row1Segs.join(sep), width);

  // Row 2 (crisp semantic colors — no washed-out dim+gray!): Cache + Daily stats · Quota · Tier-2 · Cost
  const row2Parts = [];
  if (sl.showDailyStats) {
    if (sessionCachePct && todayCachePct && isWide) {
      row2Parts.push(
        colorize
          ? `${ANSI.white}Cache${ANSI.reset} ${stylePct(sessionCacheVal, sessionCachePct)} ${ANSI.white}(day ${todayCachePct})${ANSI.reset}`
          : `Cache ${sessionCachePct} (day ${todayCachePct})`,
      );
    } else if (sessionCachePct) {
      row2Parts.push(
        colorize
          ? `${ANSI.white}Cache${ANSI.reset} ${stylePct(sessionCacheVal, sessionCachePct)}`
          : `Cache ${sessionCachePct}`,
      );
    } else if (todayCachePct) {
      row2Parts.push(
        colorize
          ? `${ANSI.white}Day cache${ANSI.reset} ${stylePct(todayCacheVal, todayCachePct)}`
          : `Day cache ${todayCachePct}`,
      );
    }
    if (daily.todayTotalTokens > 0) {
      const tokStr = `${formatCompactTokens(daily.todayTotalTokens)} tok`;
      row2Parts.push(colorize ? `${ANSI.white}Today${ANSI.reset} ${ANSI.brightWhite}${tokStr}${ANSI.reset}` : `Today ${tokStr}`);
    }
  } else if (sessionCachePct) {
    row2Parts.push(
      colorize
        ? `${ANSI.white}Cache${ANSI.reset} ${stylePct(sessionCacheVal, sessionCachePct)}`
        : `Cache ${sessionCachePct}`,
    );
  }

  if (quotaFull) {
    const qPrefix = isWide && sl.preset === "full" ? (colorize ? `${ANSI.white}Quota${ANSI.reset} ` : "Quota ") : "";
    row2Parts.push(`${qPrefix}${quotaFull}`);
  }
  if (tier2Text) {
    row2Parts.push(tier2Text);
  }
  if (sl.preset === "full" && isWide) {
    const costUsd = numField(safePayload.cost, ["total_cost_usd", "totalCostUsd"]);
    if (costUsd !== null && costUsd > 0) {
      const costStr = `$${costUsd.toFixed(2)}`;
      row2Parts.push(colorize ? `${ANSI.yellow}${costStr}${ANSI.reset}` : costStr);
    }
  }

  if (row2Parts.length === 0) {
    return row1;
  }

  const row2 = truncateVisible(row2Parts.join(sep), width);
  return `${row1}\n${row2}`;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const target = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === "win32"
    ? import.meta.url.toLowerCase() === target.toLowerCase()
    : import.meta.url === target;
}

async function main() {
  const raw = await readStdinJson();
  let payload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    // Malformed stdin -> render safe fallback and exit 0
  }
  const output = formatStatusLine(payload, { stateDir: defaultStateDir() });
  if (output) {
    process.stdout.write(`${output}\n`);
  }
}

if (isMainModule()) {
  main()
    .catch(() => {
      // Never fail TUI statusLine rendering
    })
    .finally(() => {
      process.exit(0);
    });
}
