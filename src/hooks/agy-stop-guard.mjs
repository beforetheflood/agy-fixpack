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
// 3. Bounded retry cap (default max 3 per conversation in `<stateDir>/agy-fixpack/stop-state/`).
// 4. No-progress stall guard (git status + diff SHA-256 fingerprint: if continuation produced zero change, allow stop).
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
const TAIL_BYTES = 32 * 1024;
const AUDIT_TAIL_BYTES = 16 * 1024;

function parseArg(flag, fallback = "") {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const DEFAULT_STATE_DIR = parseArg(
  "--state-dir",
  process.env.AGY_FIXPACK_STATE_DIR || process.env.OVIS_STATE_DIR || "",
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

function readLatestUserInputFromTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = statSync(transcriptPath).size;
    const windowBytes = Math.min(size, TAIL_BYTES);
    if (windowBytes <= 0) return null;
    const buf = Buffer.alloc(windowBytes);
    const bytesRead = readSync(fd, buf, 0, windowBytes, size - windowBytes);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.type === "USER_INPUT" && typeof entry.content === "string") {
          return unwrapUserRequestText(entry.content);
        }
      } catch {
        // ignore partial/malformed line
      }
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
  return transcriptIndicatesSubagent(transcriptPath);
}

function getLatestPromptText(payload, transcriptPath) {
  const fromPayload = unwrapUserRequestText(payload?.lastUserInput || payload?.last_user_input || "");
  if (fromPayload) return fromPayload;
  return readLatestUserInputFromTranscript(transcriptPath) ?? "";
}

function computeGitDirtyAndFingerprint(cwd) {
  try {
    const status = execSync("git status --porcelain", {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!status.trim()) return { dirty: false, fingerprint: null };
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
      .digest("hex");
    return { dirty: true, fingerprint: hash };
  } catch {
    return { dirty: false, fingerprint: null };
  }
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
  if (!stateDir || !conversationId) return { retries: 0, lastFingerprint: null, updatedAt: 0 };
  const file = stopStateFilePath(stateDir, conversationId);
  if (!existsSync(file)) return { retries: 0, lastFingerprint: null, updatedAt: 0 };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return {
      retries: typeof parsed.retries === "number" && Number.isFinite(parsed.retries) && parsed.retries >= 0 ? parsed.retries : 0,
      lastFingerprint: typeof parsed.lastFingerprint === "string" ? parsed.lastFingerprint : null,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return { retries: 0, lastFingerprint: null, updatedAt: 0 };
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

  const latestPrompt = getLatestPromptText(payload, transcriptPath);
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
  if (!verifyCmd) return { decision: "allow", reason: "no verification command configured or detected" };

  const conversationId = payload?.conversationId || payload?.conversation_id || null;
  const maxRetries = Math.max(1, opts.maxRetries ?? DEFAULT_MAX_RETRIES);
  const strikeLimit = Math.max(1, opts.strikeLimit ?? DEFAULT_FAILURE_STRIKE_LIMIT);

  // Determine dirty status + workspace progress fingerprint
  let dirty = false;
  let fingerprint = null;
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
  }

  if (!dirty) {
    if (stateDir && conversationId) {
      writeStopState(stateDir, conversationId, { retries: 0, lastFingerprint: null });
    }
    return { decision: "allow", reason: "workspace has no uncommitted changes" };
  }

  // Optional 3-strike failure ledger release so broken-tool loops reach the user
  if (stateDir && conversationId && opts.failureLedger !== false) {
    const ledger = checkFailureLedger(stateDir, conversationId, strikeLimit);
    if (ledger.struck) {
      return { decision: "allow", reason: `released: tool ${ledger.tool} failed ${ledger.count} times in a row` };
    }
  }

  const state = readStopState(stateDir, conversationId);

  // Bounded retry cap per conversation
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
      execSync(verifyCmd, { cwd, windowsHide: true, encoding: "utf8", timeout: 50_000, stdio: ["ignore", "pipe", "pipe"] });
    }
    if (stateDir && conversationId) {
      writeStopState(stateDir, conversationId, { retries: 0, lastFingerprint: null });
    }
    return { decision: "allow", reason: `verification passed: ${verifyCmd}` };
  } catch (err) {
    const nextRetries = state.retries + 1;
    if (stateDir && conversationId) {
      writeStopState(stateDir, conversationId, {
        retries: nextRetries,
        lastFingerprint: fingerprint,
      });
    }
    const stderr = String(err?.stderr || err?.stdout || err?.message || "").slice(-1500);
    return {
      decision: "continue",
      reason: `[agy-fixpack stop-test-gate (${nextRetries}/${maxRetries})] Verification command \`${verifyCmd}\` failed while workspace has uncommitted changes. Fix the failure before concluding:\n${stderr}`,
    };
  }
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
    if (existsSync(join(cwd, "pyproject.toml")) || existsSync(join(cwd, "pytest.ini")) || existsSync(join(cwd, "setup.cfg"))) return "python -m pytest -q";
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

function isInternalSummarizer() {
  return process.env.AGY_FIXPACK_INTERNAL_SUMMARIZER === "1" || process.env.AGY_NEXT_INTERNAL_SUMMARIZER === "1";
}

async function main() {
  if (isInternalSummarizer()) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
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
