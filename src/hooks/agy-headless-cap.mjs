#!/usr/bin/env node
// Zero-dependency PreInvocation hook for agy-fixpack headless `-p` compaction relay.
// - Only active when AGY_FIXPACK_HEADLESS_SENTINEL is set by `agy-wrapper.ts`. At the cap it asks the live session
//   to write its own handoff summary; once written it stops the run so the wrapper relays to Gen #2. When the
//   session ignores the request (bounded retries) the run simply continues under agy's own compaction.
// - Optionally emits non-destructive 3-strike failure-ledger advisory for main sessions when enabled.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildInSessionSummaryInstruction } from "../shared/summary-instruction.mjs";

const HEADLESS_MARKER_PREFIX = "[AGY_FIXPACK_COMPACT_SUMMARIZE:";

/** Deterministic per-generation nonce taken from the wrapper's sentinel file name (`cap-<nonce>.json`). */
export function sentinelNonce(sentinelPath) {
  const m = /cap-([A-Za-z0-9._-]+)\.json$/.exec(basename(String(sentinelPath)));
  return m ? m[1] : "gen";
}

export function summaryRequestPath(sentinelPath) {
  return `${sentinelPath}.summary-request.json`;
}

/** How many times one generation asks the session for its handoff summary before leaving the context to agy. */
export const MAX_HEADLESS_SUMMARY_REQUESTS = 2;

/** The summary file when the session has written a usable summary into it, otherwise null. */
function writtenSummaryFile(summaryFile) {
  if (typeof summaryFile !== "string" || !summaryFile) return null;
  try {
    const st = statSync(summaryFile);
    return st.isFile() && st.size >= 80 ? summaryFile : null;
  } catch {
    return null;
  }
}

function parseNumArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    const parsed = Number(process.argv[idx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function parseStrArg(flag, fallback = "") {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const DEFAULT_STATE_DIR = parseStrArg(
  "--state-dir",
  process.env.AGY_FIXPACK_STATE_DIR || "",
);
const DEFAULT_STRIKE_LIMIT = parseNumArg(
  "--strike-limit",
  Number(process.env.AGY_FIXPACK_FAILURE_STRIKE_LIMIT || process.env.AGY_NEXT_FAILURE_STRIKE_LIMIT || 3),
);
const TAIL_BYTES = 64 * 1024;
const HEAD_BYTES = 8 * 1024;
const AUDIT_TAIL_BYTES = 16 * 1024;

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

function resolveTranscript(payload) {
  const raw = payload.transcriptPath || payload.transcript_path;
  if (typeof raw === "string" && raw.trim()) {
    if (basename(raw) === "transcript.jsonl") {
      const full = join(dirname(raw), "transcript_full.jsonl");
      if (existsSync(full)) return full;
    }
    return raw;
  }
  const sessionId = payload.conversationId || payload.conversation_id || payload.sessionId || payload.session_id;
  if (!sessionId) return null;
  const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), ".gemini", "antigravity-cli");
  return join(appDataDir, "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
}

function transcriptIndicatesChildSession(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return false;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = Math.min(HEAD_BYTES, statSync(transcriptPath).size);
    if (size <= 0) return false;
    const buf = Buffer.alloc(size);
    const bytesRead = readSync(fd, buf, 0, size, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8");
    return /parent_conversation_id|parentConversationId|subagent_reminder|You are a subagent|invoked as a subagent/i.test(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

function isChildSessionPayload(payload, transcriptPath) {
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
  return transcriptIndicatesChildSession(transcriptPath);
}

function parseUsageTotalFromLines(lines) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    if (!/usage|input_tokens|prompt_tokens|promptTokens|promptTokenCount|prompt_token_count|inputTokens/i.test(line)) continue;
    try {
      const entry = JSON.parse(line);
      const src = (entry.usage && typeof entry.usage === "object")
        ? entry.usage
        : (entry.token_usage && typeof entry.token_usage === "object")
          ? entry.token_usage
          : entry;
      const num = (keys) => {
        for (const k of keys) {
          if (typeof src[k] === "number" && Number.isFinite(src[k]) && src[k] >= 0) return src[k];
        }
        return 0;
      };
      const cacheRead = num(["cache_read_tokens", "cache_read_input_tokens", "cached_content_token_count", "cachedContentTokenCount", "cacheReadTokens", "cachedReadTokens"]);
      const cacheCreate = num(["cache_creation_tokens", "cache_creation_input_tokens", "cache_write_tokens", "cacheCreationTokens", "cachedWriteTokens"]);
      // agy records `input_tokens` WITHOUT the cached part (next to `cache_read_tokens`), so the context is
      // the sum. Raw Gemini/OpenAI `prompt*` counts already include the cached tokens and are used as-is.
      const exclusiveInput = num(["input_tokens", "inputTokens"]);
      const inclusivePrompt = num(["prompt_tokens", "promptTokens", "promptTokenCount", "prompt_token_count"]);
      const total = exclusiveInput > 0 || inclusivePrompt === 0
        ? exclusiveInput + cacheRead + cacheCreate
        : Math.max(inclusivePrompt, cacheRead) + cacheCreate;
      if (total > 0) return total;
    } catch {
      // ignore partial/malformed line
    }
  }
  return null;
}

function estimateTokensFromTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const fileSize = statSync(transcriptPath).size;
    const windows = [TAIL_BYTES, 512 * 1024, 4 * 1024 * 1024];
    let prevStart = fileSize;
    for (const winBytes of windows) {
      const start = Math.max(0, fileSize - winBytes);
      const end = prevStart === fileSize ? fileSize : Math.min(fileSize, prevStart + 8192);
      if (end <= start) break;
      const len = end - start;
      const buf = Buffer.alloc(len);
      const bytesRead = len > 0 ? readSync(fd, buf, 0, len, start) : 0;
      const raw = buf.subarray(0, bytesRead).toString("utf8");
      const lines = raw.split("\n");
      if (start > 0 && lines.length > 1) lines.shift();
      const found = parseUsageTotalFromLines(lines);
      if (found !== null) return found;
      prevStart = start;
      if (start === 0) break;
    }
    return Math.ceil(fileSize / 4);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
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

function strikeMarkerPath(conversationId, stateDir) {
  const dir = stateDir ? join(resolvePluginDir(stateDir), "strike-warned") : join(tmpdir(), "agy-fixpack-strike-warned");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${String(conversationId).replace(/[^a-zA-Z0-9._-]/g, "_")}.strike`);
}

export function checkFailureLedgerStrike(stateDir, conversationId, strikeLimit = DEFAULT_STRIKE_LIMIT) {
  if (!stateDir || !conversationId || strikeLimit <= 0) return { struck: false, tool: null, count: 0, lastTs: null };
  const auditFile = join(resolvePluginDir(stateDir), "tool-audit.jsonl");
  if (!existsSync(auditFile)) return { struck: false, tool: null, count: 0, lastTs: null };
  let fd;
  try {
    fd = openSync(auditFile, "r");
    const size = statSync(auditFile).size;
    const windowBytes = Math.min(size, AUDIT_TAIL_BYTES);
    if (windowBytes <= 0) return { struck: false, tool: null, count: 0, lastTs: null };
    const buf = Buffer.alloc(windowBytes);
    const bytesRead = readSync(fd, buf, 0, windowBytes, size - windowBytes);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
    let consecutiveTool = null;
    let consecutiveErrors = 0;
    let lastTs = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.conversationId !== conversationId) continue;
      const err = typeof entry.error === "string" ? entry.error.trim() : "";
      if (!err) break;
      const tool = typeof entry.tool === "string" && entry.tool ? entry.tool : "unknown";
      if (consecutiveTool === null) {
        consecutiveTool = tool;
        consecutiveErrors = 1;
        lastTs = entry.ts ?? null;
      } else if (consecutiveTool === tool) {
        consecutiveErrors += 1;
      } else {
        break;
      }
      if (consecutiveErrors >= strikeLimit) {
        return { struck: true, tool: consecutiveTool, count: consecutiveErrors, lastTs };
      }
    }
  } catch {
    return { struck: false, tool: null, count: 0, lastTs: null };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
  return { struck: false, tool: null, count: 0, lastTs: null };
}

function writeSentinelAtomic(sentinelPath, data) {
  const tmp = `${sentinelPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(sentinelPath), { recursive: true });
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    renameSync(tmp, sentinelPath);
    return true;
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
    return false;
  }
}

function readJsonSafe(p) {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}

function resolveUsedTokens(payload, transcriptPath) {
  for (const key of ["contextTokens", "context_tokens", "usedTokens", "used_tokens", "inputTokens", "input_tokens"]) {
    const val = payload?.[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      return val;
    }
  }
  return estimateTokensFromTranscript(transcriptPath);
}

export function evaluateHeadlessCap(payload, options = {}) {
  const stateDir = options.stateDir ?? DEFAULT_STATE_DIR;
  const strikeLimit = options.strikeLimit ?? DEFAULT_STRIKE_LIMIT;
  const convId = payload?.conversationId || payload?.conversation_id || payload?.sessionId || payload?.session_id || null;
  const transcriptPath = resolveTranscript(payload);

  if (isChildSessionPayload(payload, transcriptPath)) {
    return {};
  }

  // Record physical sessionId for headless `-p` wrapper when AGY_FIXPACK_SESSION_FILE is provided,
  // so clean Gen #2+ completions (that do not hit cap) still update conversation-map.json.
  const sessionFile = String(options.headlessSessionFile ?? process.env.AGY_FIXPACK_SESSION_FILE ?? "").trim();
  if (sessionFile && convId) {
    writeSentinelAtomic(sessionFile, {
      sessionId: convId,
      transcriptPath,
      cwd: payload?.cwd || process.cwd(),
      updatedAt: Date.now(),
    });
  }

  // Opt-in headless `-p` cap-stop ONLY when AGY_FIXPACK_HEADLESS_SENTINEL and AGY_FIXPACK_HEADLESS_CAP are explicitly set.
  // Interactive main sessions (without these env vars) remain completely untouched!
  const headlessSentinel = String(options.headlessSentinel ?? process.env.AGY_FIXPACK_HEADLESS_SENTINEL ?? "").trim();
  const headlessCap = Number(options.headlessCap ?? process.env.AGY_FIXPACK_HEADLESS_CAP ?? 0);
  if (headlessSentinel && Number.isFinite(headlessCap) && headlessCap > 0) {
    const usedTokens = resolveUsedTokens(payload, transcriptPath);

    if (usedTokens !== null && usedTokens >= headlessCap) {
      const requestFile = summaryRequestPath(headlessSentinel);
      const existingRequest = existsSync(requestFile) ? readJsonSafe(requestFile) : null;
      const writtenSummary = existingRequest ? writtenSummaryFile(existingRequest.summaryFile) : null;
      if (writtenSummary) {
        // Step 2: the session wrote its summary. Stop before the next model call; the wrapper relays the task to a
        // fresh generation built from that summary.
        writeSentinelAtomic(headlessSentinel, {
          reason: "context_cap_reached",
          conversationId: convId,
          transcriptPath,
          usedTokens,
          capTokens: headlessCap,
          summaryFile: writtenSummary,
          cwd: payload?.cwd || process.cwd(),
          timestamp: new Date().toISOString(),
        });
        return {
          terminationBehavior: "terminate",
          injectSteps: [
            {
              errorMessage: {
                userMessage: `[agy-fixpack] Context budget reached (${usedTokens.toLocaleString()} / ${headlessCap.toLocaleString()} tokens). Handing off to a fresh generation — this is expected, not a failure.`,
              },
            },
          ],
        };
      }

      const requestCount = existingRequest
        ? (Number.isInteger(existingRequest.requests) && existingRequest.requests > 0 ? existingRequest.requests : 1)
        : 0;
      if (requestCount < MAX_HEADLESS_SUMMARY_REQUESTS) {
        // Step 1: ask the still-warm session to write its own summary (reuses the prompt cache; no cold re-read).
        // Asked again on the next call when the previous request was ignored, up to the limit.
        const nonce = sentinelNonce(headlessSentinel);
        const artifactDir = typeof payload?.artifactDirectoryPath === "string" && payload.artifactDirectoryPath ? payload.artifactDirectoryPath : "";
        const baseDir = artifactDir && existsSync(artifactDir) ? artifactDir : (payload?.cwd && existsSync(payload.cwd) ? payload.cwd : dirname(headlessSentinel));
        const summaryFile = typeof existingRequest?.summaryFile === "string" && existingRequest.summaryFile
          ? existingRequest.summaryFile
          : join(baseDir, `.agy-fixpack-summary-${nonce}.tmp.md`);
        const requested = writeSentinelAtomic(requestFile, {
          conversationId: convId,
          transcriptPath,
          summaryFile,
          usedTokens,
          capTokens: headlessCap,
          cwd: payload?.cwd || process.cwd(),
          requests: requestCount + 1,
          requestedAtInvocation: typeof payload?.invocationNum === "number" ? payload.invocationNum : null,
          timestamp: new Date().toISOString(),
        });
        // Only ask when the request was recorded: an unrecorded request could not be counted, and asking on every
        // call would never stop.
        if (requested) return {
          terminationBehavior: "",
          injectSteps: [
            {
              systemMessage: {
                systemMessage: buildInSessionSummaryInstruction({ mode: "headless", markerPrefix: HEADLESS_MARKER_PREFIX, tag: nonce, summaryFile }),
              },
            },
          ],
        };
      } else if (existingRequest && existingRequest.abandoned !== true) {
        // The session ignored every request. Stop asking for this generation and let the run continue: agy's own
        // compaction handles the context from here, and the wrapper returns agy's exit code when the run ends.
        writeSentinelAtomic(requestFile, { ...existingRequest, abandoned: true, abandonedAt: new Date().toISOString() });
      }
    }
  }

  // Optional lightweight 3-strike failure-ledger advisory when explicitly enabled by caller
  if (options.failureLedger === true && stateDir && convId) {
    const strike = checkFailureLedgerStrike(stateDir, convId, strikeLimit);
    if (strike.struck) {
      const markerKey = `${strike.tool}:${strike.lastTs ?? strike.count}`;
      if (options.dedupe !== false) {
        try {
          const marker = strikeMarkerPath(convId, stateDir);
          if (existsSync(marker) && readFileSync(marker, "utf8").trim() === markerKey) {
            return {};
          }
          writeFileSync(marker, markerKey, "utf8");
        } catch {}
      }
      return {
        terminationBehavior: "",
        injectSteps: [
          {
            systemMessage: {
              systemMessage: `[AGY-FIXPACK 3-STRIKE FAILURE LEDGER] Tool \`${strike.tool}\` failed ${strike.count} consecutive times in this session. Stop repeating the same failing call; inspect the root cause, change strategy, or report the blocker to the user.`,
            },
          },
        ],
      };
    }
  }
  return {};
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
  const result = evaluateHeadlessCap(payload);
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (isMainModule()) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
