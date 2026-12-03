#!/usr/bin/env node
// Zero-dependency Stop hook for agy-fixpack (stop-test-gate).
// Follows Antigravity official Stop contract:
// - Stdin: { executionNum, terminationReason, error, fullyIdle, continuationActive, cwd, conversationId, lastUserInput, transcriptPath, ... }
// - Stdout: `{ decision: "continue", reason: "..." }` to block premature stop, or `{ decision: "allow" }` to allow stop.
//
// Safety invariants:
// 1. Immediate JSON-EOF stdin reader (zero 1.5s hang on open pipes).
// 2. Skips subagents (payload fields, env, or transcript head), `/goal` & `/swarm` prompts,
//    non-`NO_TOOL_CALL` termination reasons, error exits, `continuationActive`, and synthetic `[AGY_FIXPACK_*` / `[AGY_NEXT_*` turns.
// 3. Bounded retry cap (default max 3 per user turn, state in `<stateDir>/agy-fixpack/stop-state/`); a new
//    user prompt starts a fresh budget.
// 4. No-progress stall guard (git status + diff + bounded untracked-file content SHA-256 fingerprint: if the
//    continuation produced zero change, allow stop).
// 5. Optional lightweight 3-strike failure-ledger guard reading `<stateDir>/agy-fixpack/tool-audit.jsonl`.

import { execSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SYNTHETIC_TURN_RE = /^\[AGY_(?:FIXPACK|NEXT)_[A-Z0-9_]+:/;
const ORCHESTRATED_SLASH_RE = /^\/(?:goal|swarm)(?:\s|$)/i;
const SUBAGENT_HEAD_RE = /parent_conversation_id|parentConversationId|subagent_reminder|You are a subagent|invoked as a subagent/i;
const HEAD_BYTES = 8 * 1024;
// Progressive tail windows: a turn with large tool outputs can push its USER_INPUT far from the end.
const TAIL_WINDOWS = [32 * 1024, 512 * 1024, 4 * 1024 * 1024];
// Prefix of the continuation reason this guard returns; never count it as a new user turn.
const CONTINUATION_PREFIX = "[agy-fixpack stop-test-gate";
// Bounds for hashing untracked file contents into the progress fingerprint.
const UNTRACKED_MAX_FILES = 200;
const UNTRACKED_MAX_BYTES_PER_FILE = 64 * 1024;
const UNTRACKED_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const AUDIT_TAIL_BYTES = 16 * 1024;

function parseArg(flag, fallback = "") {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const DEFAULT_STATE_DIR = parseArg(
  "--state-dir",
  process.env.AGY_FIXPACK_STATE_DIR || "",
);
const DEFAULT_MAX_RETRIES = Math.max(
  1,
  Number(
    parseArg(
      "--max-retries",
      process.env.AGY_FIXPACK_STOP_MAX_RETRIES || process.env.AGY_NEXT_STOP_MAX_RETRIES || "3",
    ),
  ) || 3,
);
const DEFAULT_FAILURE_STRIKE_LIMIT = Math.max(
  1,
  Number(
    parseArg(
      "--strike-limit",
      process.env.AGY_FIXPACK_FAILURE_STRIKE_LIMIT || process.env.AGY_NEXT_FAILURE_STRIKE_LIMIT || "3",
    ),
  ) || 3,
);

function readStdin() {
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
    const timer = setTimeout(finish, 1500);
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

function resolveTranscriptPath(payload) {
  const raw = payload?.transcriptPath || payload?.transcript_path;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const target = raw.trim();
  if (basename(target) === "transcript.jsonl") {
    const full = join(dirname(target), "transcript_full.jsonl");
    if (existsSync(full)) return full;
  }
  return target;
}

function unwrapUserRequestText(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.trim();
  if (text.startsWith("<USER_REQUEST>")) {
    const end = text.lastIndexOf("</USER_REQUEST>");
    if (end >= 0) text = text.slice("<USER_REQUEST>".length, end).trim();
  }
  return text;
}

function userTextFromEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const type = String(entry.type ?? entry.step_type ?? "").toUpperCase();
  const nested = entry.userInput ?? entry.user_input;
  const isUser = type === "USER_INPUT" || type === "CORTEX_STEP_TYPE_USER_INPUT" || (nested && typeof nested === "object");
  if (!isUser) return null;
  // Steps injected by agy itself (system / implicit sources) are not a new prompt typed by the user.
  const source = typeof entry.source === "string" ? entry.source.toUpperCase() : "";
  if (source && !/USER_EXPLICIT$/.test(source)) return null;
  let raw = null;
  if (nested && typeof nested === "object") {
    raw = nested.userResponse ?? nested.user_response ?? nested.text ?? nested.query ?? null;
  }
  if (typeof raw !== "string") raw = typeof entry.content === "string" ? entry.content : typeof entry.text === "string" ? entry.text : null;
  if (typeof raw !== "string") return null;
  const text = unwrapUserRequestText(raw);
  if (!text || text.startsWith(CONTINUATION_PREFIX)) return null;
  return text;
}

/**
 * Returns the latest genuine user prompt in the transcript with a stable identity:
 * `{ text, key }` where `key` changes for every new user turn (even when the same text is repeated).
 */
export function readLatestUserTurnFromTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = statSync(transcriptPath).size;
    if (size <= 0) return null;
    for (const win of TAIL_WINDOWS) {
      const windowBytes = Math.min(size, win);
      const buf = Buffer.alloc(windowBytes);
      const bytesRead = readSync(fd, buf, 0, windowBytes, size - windowBytes);
      const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
      // Line 0 may be cut by the window start unless the window covers the whole file.
      const firstComplete = windowBytes < size ? 1 : 0;
      for (let i = lines.length - 1; i >= firstComplete; i -= 1) {
        const line = lines[i]?.trim();
        if (!line) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        const text = userTextFromEntry(entry);
        if (text === null) continue;
        const stepIndex = entry.step_index ?? entry.stepIndex ?? null;
        const createdAt = entry.created_at ?? entry.createdAt ?? null;
        // Without a step index or timestamp fall back to the byte offset of the line from the file start,
        // which also differs between two prompts with the same text.
        let anchor = `${stepIndex ?? ""}|${createdAt ?? ""}`;
        if (stepIndex === null && createdAt === null) {
          let tailLen = 0;
          for (let j = lines.length - 1; j >= i; j -= 1) tailLen += Buffer.byteLength(lines[j], "utf8") + (j === lines.length - 1 ? 0 : 1);
          anchor = `off:${size - tailLen}`;
        }
        return { text, key: createHash("sha256").update(`${anchor}\0${text}`).digest("hex").slice(0, 32) };
      }
      if (windowBytes >= size) break;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
  return null;
}

function transcriptIndicatesSubagent(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return false;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = Math.min(HEAD_BYTES, statSync(transcriptPath).size);
    if (size <= 0) return false;
    const buf = Buffer.alloc(size);
    const bytesRead = readSync(fd, buf, 0, size, 0);
    return SUBAGENT_HEAD_RE.test(buf.subarray(0, bytesRead).toString("utf8"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

export function isSubagentPayload(payload, transcriptPath = resolveTranscriptPath(payload)) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.isSubagent === true || payload.is_subagent === true) return true;
  if (typeof payload.parentConversationId === "string" && payload.parentConversationId.length > 0) return true;
  if (typeof payload.parent_conversation_id === "string" && payload.parent_conversation_id.length > 0) return true;
  if (typeof payload.agentRole === "string" && /subagent/i.test(payload.agentRole)) return true;
  if (typeof payload.agent_role === "string" && /subagent/i.test(payload.agent_role)) return true;
  if (process.env.AGY_IS_SUBAGENT === "1" || Boolean(process.env.AGY_PARENT_CONVERSATION_ID)) return true;
  // agy 1.5.20 hands a subagent's hooks `lastUserInput: ""`; the main conversation always carries the prompt.
  const last = payload.lastUserInput ?? payload.last_user_input;
  if (typeof last === "string" && last.trim() === "") return true;
  return transcriptIndicatesSubagent(transcriptPath);
}

function getLatestUserTurn(payload, transcriptPath) {
  const fromTranscript = readLatestUserTurnFromTranscript(transcriptPath);
  // After `/compact`, a turn started by a background task finishing still carries lastUserInput "/compact".
  const rawPayload = unwrapUserRequestText(payload?.lastUserInput || payload?.last_user_input || "");
  const fromPayload = /^\s*\/compact\b/.test(rawPayload) ? "" : rawPayload;
  const text = fromPayload || fromTranscript?.text || "";
  let key = fromTranscript?.key ?? null;
  if (!key && fromPayload && !fromPayload.startsWith(CONTINUATION_PREFIX)) {
    key = createHash("sha256").update(`text\0${fromPayload}`).digest("hex").slice(0, 32);
  }
  return { text, key };
}

function computeGitDirtyAndFingerprint(cwd) {
  try {
    const status = execSync("git status --porcelain -uall", {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!status.trim()) return { dirty: false, fingerprint: null, paths: [] };
    let diff = "";
    let cachedDiff = "";
    try {
      diff = execSync("git diff --no-ext-diff", {
        cwd,
        windowsHide: true,
        encoding: "utf8",
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {}
    try {
      cachedDiff = execSync("git diff --cached --no-ext-diff", {
        cwd,
        windowsHide: true,
        encoding: "utf8",
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {}
    const hash = createHash("sha256")
      .update(status)
      .update("\0")
      .update(diff)
      .update("\0")
      .update(cachedDiff)
      .update("\0");
    hashUntrackedContents(cwd, hash);
    return { dirty: true, fingerprint: hash.digest("hex"), paths: parsePorcelainPaths(status) };
  } catch {
    return { dirty: false, fingerprint: null, paths: [] };
  }
}

/** Paths from `git status --porcelain` (v1): "XY path" or "XY old -> new" (the new name counts). */
export function parsePorcelainPaths(status) {
  const out = [];
  for (const line of String(status).split("\n")) {
    if (line.length < 4) continue;
    let p = line.slice(3);
    const arrow = p.indexOf(" -> ");
    if (arrow >= 0) p = p.slice(arrow + 4);
    p = p.trim().replace(/^"(.*)"$/, "$1");
    if (p) out.push(p);
  }
  return out;
}

// Files no test suite reads: prose, plain text and images. A change limited to these never needs the test gate.
const NON_CODE_EXT_RE = /\.(?:md|mdx|markdown|txt|rst|adoc|png|jpe?g|gif|svg|webp|ico)$/i;
const NON_CODE_NAME_RE = /^(?:LICEN[CS]E|COPYING|NOTICE|AUTHORS|CHANGELOG|CHANGES)(?:\.[a-z]+)?$/i;

/** True when every changed path is documentation or an image. */
export function onlyNonCodeChanges(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return false;
  return paths.every((p) => {
    const name = String(p).split(/[\\/]/).pop() || "";
    return NON_CODE_EXT_RE.test(name) || NON_CODE_NAME_RE.test(name);
  });
}

/**
 * Mixes the contents of untracked files into `hash` (status only lists their names, so editing a new
 * file would otherwise look like no progress). Bounded by file count, bytes per file and total bytes;
 * the size is always included, and the mtime only for files whose bytes are not fully hashed, so changes past
 * the byte caps still alter the fingerprint while rewriting identical small content does not.
 */
export function hashUntrackedContents(cwd, hash) {
  let listing = "";
  try {
    listing = execSync("git ls-files --others --exclude-standard -z", {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return hash;
  }
  const files = listing.split("\0").filter(Boolean).sort().slice(0, UNTRACKED_MAX_FILES);
  let budget = UNTRACKED_MAX_TOTAL_BYTES;
  const buf = Buffer.alloc(UNTRACKED_MAX_BYTES_PER_FILE);
  for (const rel of files) {
    hash.update(rel).update("\0");
    let fd;
    try {
      const abs = join(cwd, rel);
      const st = statSync(abs);
      if (!st.isFile()) continue;
      const want = Math.min(UNTRACKED_MAX_BYTES_PER_FILE, budget, st.size);
      hash.update(want < st.size ? `${st.size}:${Math.floor(st.mtimeMs)}\0` : `${st.size}\0`);
      if (want <= 0) continue;
      fd = openSync(abs, "r");
      const n = readSync(fd, buf, 0, want, 0);
      hash.update(buf.subarray(0, n));
      budget -= n;
    } catch {
      // unreadable / vanished file: its name is already hashed
    } finally {
      if (fd !== undefined) try { closeSync(fd); } catch {}
    }
  }
  return hash;
}

/**
 * Decodes verification command output for the message shown to the model. UTF-8 when valid; on Windows,
 * console tools often emit the ANSI/OEM code page (e.g. CP936), so try the locale's legacy CJK encoding
 * before falling back to lossy UTF-8.
 */
export function decodeCommandOutput(value, opts = {}) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {}
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    for (const enc of legacyEncodingsForLocale(opts.locale)) {
      try {
        return new TextDecoder(enc, { fatal: true }).decode(buf);
      } catch {}
    }
  }
  return new TextDecoder("utf-8").decode(buf);
}

function legacyEncodingsForLocale(locale) {
  let loc = locale;
  if (!loc) {
    try { loc = Intl.DateTimeFormat().resolvedOptions().locale; } catch { loc = ""; }
  }
  const l = String(loc || "").toLowerCase();
  const order = [];
  if (/^zh-(?:tw|hk|mo)|^zh-hant/.test(l)) order.push("big5");
  else if (l.startsWith("zh")) order.push("gbk");
  else if (l.startsWith("ja")) order.push("shift_jis");
  else if (l.startsWith("ko")) order.push("euc-kr");
  for (const enc of ["gbk", "shift_jis", "big5", "euc-kr"]) if (!order.includes(enc)) order.push(enc);
  return order;
}

function resolvePluginDir(stateDir) {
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

function stopStateFilePath(stateDir, conversationId) {
  const safeId = String(conversationId).replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(resolvePluginDir(stateDir), "stop-state", `${safeId}.json`);
}

function readStopState(stateDir, conversationId) {
  const empty = { retries: 0, lastFingerprint: null, turnKey: null, updatedAt: 0 };
  if (!stateDir || !conversationId) return empty;
  const file = stopStateFilePath(stateDir, conversationId);
  if (!existsSync(file)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return {
      retries: typeof parsed.retries === "number" && Number.isFinite(parsed.retries) && parsed.retries >= 0 ? parsed.retries : 0,
      lastFingerprint: typeof parsed.lastFingerprint === "string" ? parsed.lastFingerprint : null,
      turnKey: typeof parsed.turnKey === "string" ? parsed.turnKey : null,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return empty;
  }
}

function writeStopState(stateDir, conversationId, state) {
  if (!stateDir || !conversationId) return;
  const file = stopStateFilePath(stateDir, conversationId);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      tmp,
      JSON.stringify({ conversationId, ...state, updatedAt: Date.now() }, null, 2) + "\n",
      "utf8",
    );
    renameSync(tmp, file);
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
  }
}

/**
 * Lightweight 3-strike failure-ledger check over `<stateDir>/agy-fixpack/tool-audit.jsonl`.
 * Returns `{ struck: true, tool, count }` if the latest `strikeLimit` audit entries for this
 * conversation are consecutive errors on the same tool (preventing infinite verify loops on broken tools).
 */
export function checkFailureLedger(stateDir, conversationId, strikeLimit = DEFAULT_FAILURE_STRIKE_LIMIT) {
  if (!stateDir || !conversationId || strikeLimit <= 0) return { struck: false, tool: null, count: 0 };
  const auditFile = join(resolvePluginDir(stateDir), "tool-audit.jsonl");
  if (!existsSync(auditFile)) return { struck: false, tool: null, count: 0 };
  let fd;
  try {
    fd = openSync(auditFile, "r");
    const size = statSync(auditFile).size;
    const windowBytes = Math.min(size, AUDIT_TAIL_BYTES);
    if (windowBytes <= 0) return { struck: false, tool: null, count: 0 };
    const buf = Buffer.alloc(windowBytes);
    const bytesRead = readSync(fd, buf, 0, windowBytes, size - windowBytes);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
    let consecutiveTool = null;
    let consecutiveErrors = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.conversationId !== conversationId) continue;
      const err = typeof entry.error === "string" ? entry.error.trim() : "";
      if (!err) break; // A successful tool call broke the failure streak
      const tool = typeof entry.tool === "string" && entry.tool ? entry.tool : "unknown";
      if (consecutiveTool === null) {
        consecutiveTool = tool;
        consecutiveErrors = 1;
      } else if (consecutiveTool === tool) {
        consecutiveErrors += 1;
      } else {
        break;
      }
      if (consecutiveErrors >= strikeLimit) {
        return { struck: true, tool: consecutiveTool, count: consecutiveErrors };
      }
    }
  } catch {
    return { struck: false, tool: null, count: 0 };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
  return { struck: false, tool: null, count: 0 };
}

export function evaluateStopGate(payload, opts = {}) {
  if (payload?.continuationActive === true || payload?.stop_hook_active === true) {
    return { decision: "allow" };
  }
  if (payload?.fullyIdle === false) {
    return { decision: "allow" };
  }
  if (typeof payload?.error === "string" && payload.error.trim().length > 0) {
    return { decision: "allow" };
  }
  if (payload?.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") {
    return { decision: "allow" };
  }

  const transcriptPath = resolveTranscriptPath(payload);
  if (isSubagentPayload(payload, transcriptPath)) {
    return { decision: "allow" };
  }

  const userTurn = getLatestUserTurn(payload, transcriptPath);
  const latestPrompt = userTurn.text;
  if (latestPrompt) {
    if (SYNTHETIC_TURN_RE.test(latestPrompt)) {
      return { decision: "allow" };
    }
    if (ORCHESTRATED_SLASH_RE.test(latestPrompt)) {
      return { decision: "allow" };
    }
  }

  const cwd = String(payload?.cwd || process.cwd());
  const stateDir = opts.stateDir ?? DEFAULT_STATE_DIR;
  // Before 2026-12 the gate only read AGY_FIXPACK_VERIFY_CMD, which nothing ever set, so it never fired.
  const configured = (
    opts.verifyCmd ?? process.env.AGY_FIXPACK_VERIFY_CMD ?? process.env.AGY_NEXT_VERIFY_CMD ?? readConfiguredVerifyCmd(stateDir)
  ).trim();
  const verifyCmd = configured === "auto" ? detectProjectVerifyCmd(cwd) : configured;
  const timeoutMs = (opts.timeoutSec ?? readConfiguredTimeoutSec(stateDir)) * 1000;
  if (!verifyCmd) return { decision: "allow", reason: "no verification command configured or detected" };

  const conversationId = payload?.conversationId || payload?.conversation_id || null;
  const maxRetries = Math.max(1, opts.maxRetries ?? DEFAULT_MAX_RETRIES);
  const strikeLimit = Math.max(1, opts.strikeLimit ?? DEFAULT_FAILURE_STRIKE_LIMIT);

  // Determine dirty status + workspace progress fingerprint
  let dirty = false;
  let fingerprint = null;
  let changedPaths = Array.isArray(opts.changedPaths) ? opts.changedPaths : null;
  if (typeof opts.getWorkspaceFingerprint === "function") {
    fingerprint = opts.getWorkspaceFingerprint(cwd);
    dirty = opts.hasDirtyChanges ? Boolean(opts.hasDirtyChanges(cwd)) : Boolean(fingerprint);
  } else if (typeof opts.hasDirtyChanges === "function") {
    dirty = Boolean(opts.hasDirtyChanges(cwd));
    fingerprint = null;
  } else {
    const snap = computeGitDirtyAndFingerprint(cwd);
    dirty = snap.dirty;
    fingerprint = snap.fingerprint;
    changedPaths ??= snap.paths;
  }

  if (!dirty) {
    if (stateDir && conversationId) {
      writeStopState(stateDir, conversationId, { retries: 0, lastFingerprint: null, turnKey: userTurn.key });
    }
    return { decision: "allow", reason: "workspace has no uncommitted changes" };
  }
  if (changedPaths && onlyNonCodeChanges(changedPaths)) {
    return { decision: "allow", reason: "only documentation or images changed" };
  }

  // Optional 3-strike failure ledger release so broken-tool loops reach the user
  if (stateDir && conversationId && opts.failureLedger !== false) {
    const ledger = checkFailureLedger(stateDir, conversationId, strikeLimit);
    if (ledger.struck) {
      return { decision: "allow", reason: `released: tool ${ledger.tool} failed ${ledger.count} times in a row` };
    }
  }

  let state = readStopState(stateDir, conversationId);
  // A new user prompt gets a fresh retry budget; without a turn identity the stored state is kept.
  if (userTurn.key && state.turnKey !== userTurn.key) {
    state = { retries: 0, lastFingerprint: null, turnKey: userTurn.key, updatedAt: 0 };
  }

  // Bounded retry cap per user turn
  if (stateDir && conversationId && state.retries >= maxRetries) {
    return { decision: "allow", reason: `released after ${state.retries}/${maxRetries} verification retries` };
  }

  // No-progress stall guard: if continuation produced zero workspace change, release to user
  if (
    stateDir &&
    conversationId &&
    state.retries > 0 &&
    state.lastFingerprint &&
    fingerprint &&
    state.lastFingerprint === fingerprint
  ) {
    return { decision: "allow", reason: "released: no workspace progress since the last retry (stall)" };
  }

  try {
    if (opts.runVerify) {
      opts.runVerify(verifyCmd, cwd);
    } else {
      // Raw bytes: the output may not be UTF-8 (Windows console code pages); decoded below on failure.
      execSync(verifyCmd, { cwd, windowsHide: true, timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
    }
    if (stateDir && conversationId) {
      writeStopState(stateDir, conversationId, { retries: 0, lastFingerprint: null, turnKey: state.turnKey });
    }
    return { decision: "allow", reason: `verification passed: ${verifyCmd}` };
  } catch (err) {
    // A suite slower than the limit is not a failing suite: never block the stop on a timeout.
    if (err?.code === "ETIMEDOUT") {
      return {
        decision: "allow",
        reason: `verification \`${verifyCmd}\` did not finish within ${Math.round(timeoutMs / 1000)} s (stopGuard.timeoutSec); not blocking`,
      };
    }
    const nextRetries = state.retries + 1;
    if (stateDir && conversationId) {
      writeStopState(stateDir, conversationId, {
        retries: nextRetries,
        lastFingerprint: fingerprint,
        turnKey: state.turnKey,
      });
    }
    const nonEmpty = (v) => (v !== undefined && v !== null && v.length > 0 ? v : null);
    const output = nonEmpty(err?.stderr) ?? nonEmpty(err?.stdout);
    const stderr = (output !== null ? decodeCommandOutput(output) : String(err?.message || "")).slice(-1500);
    return {
      decision: "continue",
      reason: `[agy-fixpack stop-test-gate (${nextRetries}/${maxRetries})] Verification command \`${verifyCmd}\` failed while workspace has uncommitted changes. Fix the failure before concluding:\n${stderr}`,
    };
  }
}

function readConfiguredTimeoutSec(stateDir) {
  try {
    const n = JSON.parse(readFileSync(join(resolvePluginDir(stateDir), "config.json"), "utf8"))?.stopGuard?.timeoutSec;
    if (typeof n === "number" && Number.isFinite(n)) return Math.min(600, Math.max(10, Math.floor(n)));
  } catch {}
  return 110;
}

function readConfiguredVerifyCmd(stateDir) {
  if (!stateDir) return "auto";
  try {
    const cfg = JSON.parse(readFileSync(join(resolvePluginDir(stateDir), "config.json"), "utf8"));
    return typeof cfg?.stopGuard?.verifyCmd === "string" ? cfg.stopGuard.verifyCmd : "auto";
  } catch {
    return "auto";
  }
}

/**
 * The project's own Python runs its tests: a `.venv` interpreter first, then `uv run` for a uv project (uv.lock),
 * and only then the `python` on PATH, which often lacks the project's pytest.
 */
function pythonTestCommand(cwd) {
  const win = process.platform === "win32";
  const venvPy = win ? join(cwd, ".venv", "Scripts", "python.exe") : join(cwd, ".venv", "bin", "python");
  if (existsSync(venvPy)) return `"${venvPy}" -m pytest -q`;
  if (existsSync(join(cwd, "uv.lock"))) return "uv run --frozen pytest -q";
  return "python -m pytest -q";
}

/** Detect the project's own test command from the agent's cwd (no network, no installs). */
export function detectProjectVerifyCmd(cwd) {
  try {
    const pkgPath = join(cwd, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const test = pkg?.scripts?.test;
      if (typeof test === "string" && test.trim() && !/no test specified/i.test(test)) {
        if (existsSync(join(cwd, "bun.lock")) || existsSync(join(cwd, "bun.lockb"))) return "bun run test";
        if (existsSync(join(cwd, "pnpm-lock.yaml"))) return "pnpm test";
        if (existsSync(join(cwd, "yarn.lock"))) return "yarn test";
        return "npm test --silent";
      }
    }
    if (existsSync(join(cwd, "Cargo.toml"))) return "cargo test --quiet";
    if (existsSync(join(cwd, "go.mod"))) return "go test ./...";
    if (existsSync(join(cwd, "pyproject.toml")) || existsSync(join(cwd, "pytest.ini")) || existsSync(join(cwd, "setup.cfg"))) {
      return pythonTestCommand(cwd);
    }
    if (existsSync(join(cwd, "Makefile")) && /^test:/m.test(readFileSync(join(cwd, "Makefile"), "utf8"))) return "make test";
  } catch {}
  return "";
}

/** Append the stop decision to <state>/debug/events.jsonl so releases and retries are auditable. */
function logStopDecision(stateDir, payload, result) {
  if (!stateDir) return;
  try {
    const dir = join(resolvePluginDir(stateDir), "debug");
    mkdirSync(dir, { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      category: "stop-guard",
      event: "check",
      level: result.decision === "continue" ? "warn" : "info",
      sessionId: payload?.conversationId || undefined,
      summary: `decision=${result.decision}`,
      data: { decision: result.decision, reason: String(result.reason || result.why || "").slice(0, 400), terminationReason: payload?.terminationReason ?? null },
    };
    writeFileSync(join(dir, "events.jsonl"), JSON.stringify(entry) + "\n", { flag: "a" });
  } catch {}
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const target = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === "win32"
    ? import.meta.url.toLowerCase() === target.toLowerCase()
    : import.meta.url === target;
}


async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    // ignore
  }
  const result = evaluateStopGate(payload);
  process.stdout.write(JSON.stringify(result) + "\n");
  logStopDecision(DEFAULT_STATE_DIR, payload, result);
}

if (isMainModule()) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
  });
}
