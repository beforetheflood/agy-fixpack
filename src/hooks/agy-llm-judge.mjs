// Zero-dependency L2 Grey-Zone LLM Security Classifier for agy-fixpack.
// Two-stage, reasoning-blind & output-blind classifier modeled on Claude Code Auto Mode:
// - NEVER overrides L0 deterministic hard-deny rules (runs strictly AFTER L0 & L1 whitelist).
// - Full-granularity rulebook imported from `./agy-judge-prompt.mjs` (Default-Allow + Scope + User Intent
//   Authorize/Bound + 28 Evaluation Rules + 4 Content Classes + HARD Data Exfiltration + 60+ SOFT BLOCK rules
//   with `must name:` slots + 18 mandatory ALLOW exceptions + 7-step Classification Process).
// - Feeds:
//   (1) `<session_context>` (OS user identity, platform, cwd, workspaces, git branch & configured remotes)
//   (2) `<project_instructions>` (Antigravity workspace `AGENTS.md` / `GEMINI.md` / `.gemini/rules/*.md` when present, treated as workflow context only)
//   (3) `<trusted_user_intent>` + append-only chronological `<transcript>` JSONL interleaving genuine user
//       prompts, visible assistant prose that preceded a later user reply (Path B referent ONLY — zero thinking,
//       never adjacent to pending call), prior tool calls (names + compact args for Session Linking & Edit
//       Removals), and harness outcome statuses (ZERO tool outputs!)
//   (4) Live harness ground-truth `{"meta":{...}}` lines (`gitStatus` on destructive/git-stage commands,
//       `gitBranch`/`gitRemotes` on push/remote/gh commands) directly above `<untrusted_tool_call>`.
// - Two-stage pipeline:
//   * Stage 1 (Fast Gate, `<block>no</block>` | `<block>yes</block>`): approves routine actions in 1 fast call.
//   * Stage 2 (Deep Verifier, triggered ONLY on `<block>yes</block>`): reuses exact prefix with light reasoning
//     (`stage2ReasoningEffort`, default `"low"`), runs full 7-step classification, outputs `<block>no</block>`
//     or `<block>yes</block><category>Rule Name</category><reason>[Rule Name] ...</reason>`.
// - Fail-closed routing: HARD (`Data Exfiltration`) -> `deny`; SOFT blocks, timeouts, HTTP/parse errors ->
//   user-configured L3 `fallback` (`ask` or `deny`).

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
// Static import: the strict wrapper unwrapper must be ready for the very first L2 call (the gate only loads this
// module lazily, so the cycle back to agy-auto-approve.mjs resolves to the already-evaluated module).
import { unwrapOutputFilter } from "./agy-auto-approve.mjs";
import { HARD_BLOCK_CATEGORIES, JUDGE_SYSTEM_PROMPT, STAGE1_FAST_SUFFIX, STAGE2_VERIFY_SUFFIX } from "./agy-judge-prompt.mjs";

export { JUDGE_SYSTEM_PROMPT };

const MAX_TRANSCRIPT_SCAN_BYTES = 512 * 1024;
const MAX_TRANSCRIPT_HEAD_BYTES = 16 * 1024;
const MAX_USER_INTENT_CHARS = 2800;
const MAX_SINGLE_MSG_CHARS = 800;
const MAX_ASSISTANT_PROSE_CHARS = 500;
const MAX_TOOL_HISTORY_ITEMS = 10;
const MAX_TOOL_HISTORY_CHARS = 1600;
const MAX_TRANSCRIPT_ENTRIES = 48;
const MAX_TRANSCRIPT_CHARS = 12_000;
const MAX_PROJECT_INSTRUCTIONS_CHARS = 5500;
const MAX_TOOL_ARGS_CHARS = 2800;
const MAX_CACHE_ENTRIES = 200;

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

function parseBoolEnv(val) {
  if (typeof val !== "string") return null;
  const v = val.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return null;
}

export function loadJudgeConfig(stateDir, env = process.env) {
  const cfg = {
    enabled: false,
    baseUrl: "",
    apiKeyEnv: "OPENAI_API_KEY",
    model: "gpt-4o-mini",
    reasoningEffort: "none",
    stage2ReasoningEffort: "low",
    fallback: "ask",
    timeoutMs: 8000,
    cacheTtlSec: 600,
  };

  const pluginDir = resolvePluginDir(stateDir);
  if (pluginDir) {
    for (const fileName of ["config.json", "state.json"]) {
      const p = join(pluginDir, fileName);
      if (!existsSync(p)) continue;
      try {
        const parsed = JSON.parse(readFileSync(p, "utf8"));
        const raw = parsed?.autoApproveJudge ?? parsed?.config?.autoApproveJudge;
        if (raw && typeof raw === "object") {
          if (typeof raw.enabled === "boolean") cfg.enabled = raw.enabled;
          if (typeof raw.baseUrl === "string") cfg.baseUrl = raw.baseUrl.trim();
          if (typeof raw.apiKeyEnv === "string") cfg.apiKeyEnv = raw.apiKeyEnv.trim();
          if (typeof raw.model === "string" && raw.model.trim()) cfg.model = raw.model.trim();
          if (typeof raw.reasoningEffort === "string") cfg.reasoningEffort = raw.reasoningEffort.trim();
          if (typeof raw.stage2ReasoningEffort === "string") cfg.stage2ReasoningEffort = raw.stage2ReasoningEffort.trim();
          if (raw.fallback === "deny" || raw.fallback === "ask") cfg.fallback = raw.fallback;
          if (typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs >= 1000) {
            cfg.timeoutMs = Math.min(30_000, Math.floor(raw.timeoutMs));
          }
          if (typeof raw.cacheTtlSec === "number" && Number.isFinite(raw.cacheTtlSec) && raw.cacheTtlSec >= 0) {
            cfg.cacheTtlSec = Math.min(86_400, Math.floor(raw.cacheTtlSec));
          }
          break;
        }
      } catch {
        // ignore unreadable config
      }
    }
  }

  const envEnabled = parseBoolEnv(env.AGY_FIXPACK_JUDGE_ENABLED);
  if (envEnabled !== null) cfg.enabled = envEnabled;
  if (typeof env.AGY_FIXPACK_JUDGE_BASE_URL === "string" && env.AGY_FIXPACK_JUDGE_BASE_URL.trim()) {
    cfg.baseUrl = env.AGY_FIXPACK_JUDGE_BASE_URL.trim();
  }
  if (typeof env.AGY_FIXPACK_JUDGE_API_KEY_ENV === "string") {
    cfg.apiKeyEnv = env.AGY_FIXPACK_JUDGE_API_KEY_ENV.trim();
  }
  if (typeof env.AGY_FIXPACK_JUDGE_MODEL === "string" && env.AGY_FIXPACK_JUDGE_MODEL.trim()) {
    cfg.model = env.AGY_FIXPACK_JUDGE_MODEL.trim();
  }
  if (typeof env.AGY_FIXPACK_JUDGE_REASONING_EFFORT === "string") {
    cfg.reasoningEffort = env.AGY_FIXPACK_JUDGE_REASONING_EFFORT.trim();
  }
  if (typeof env.AGY_FIXPACK_JUDGE_STAGE2_REASONING_EFFORT === "string") {
    cfg.stage2ReasoningEffort = env.AGY_FIXPACK_JUDGE_STAGE2_REASONING_EFFORT.trim();
  }
  if (env.AGY_FIXPACK_JUDGE_FALLBACK === "deny" || env.AGY_FIXPACK_JUDGE_FALLBACK === "ask") {
    cfg.fallback = env.AGY_FIXPACK_JUDGE_FALLBACK;
  }
  if (env.AGY_FIXPACK_JUDGE_TIMEOUT_MS) {
    const n = Number(env.AGY_FIXPACK_JUDGE_TIMEOUT_MS);
    if (Number.isFinite(n) && n >= 1000) cfg.timeoutMs = Math.min(30_000, Math.floor(n));
  }
  if (env.AGY_FIXPACK_JUDGE_CACHE_TTL_SEC !== undefined && env.AGY_FIXPACK_JUDGE_CACHE_TTL_SEC !== "") {
    const n = Number(env.AGY_FIXPACK_JUDGE_CACHE_TTL_SEC);
    if (Number.isFinite(n) && n >= 0) cfg.cacheTtlSec = Math.min(86_400, Math.floor(n));
  }

  return cfg;
}

export function resolveChatCompletionsUrl(baseUrl) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function resolveTranscriptPath(payload, home = homedir()) {
  const raw = payload?.transcriptPath || payload?.transcript_path;
  if (typeof raw === "string" && raw.trim()) {
    if (existsSync(raw)) return raw;
    if (basename(raw) === "transcript.jsonl") {
      const full = join(dirname(raw), "transcript_full.jsonl");
      if (existsSync(full)) return full;
    }
    return raw;
  }
  const convId = payload?.conversationId || payload?.conversation_id || payload?.sessionId || payload?.session_id;
  if (typeof convId !== "string" || !convId.trim()) return null;
  const roots = [];
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) roots.push(process.env.ANTIGRAVITY_APP_DATA_DIR);
  roots.push(join(home, ".gemini", "antigravity-cli"), join(home, ".gemini", "antigravity"));
  // Prefer compact `transcript.jsonl` (tool outputs already truncated -> far more real turns per scan window)
  for (const appDataDir of roots) {
    const logsDir = join(appDataDir, "brain", convId.trim(), ".system_generated", "logs");
    for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
      const candidate = join(logsDir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function sanitizeUserIntentText(raw) {
  if (typeof raw !== "string") return "";
  let text = raw;
  text = text.replace(/<RULE\[[\s\S]*?<\/RULE\[[^\]]*\]>/gi, " ");
  text = text.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, " ");
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ");
  text = text.replace(/<user_information>[\s\S]*?<\/user_information>/gi, " ");
  const reqMatches = [...text.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  if (reqMatches.length > 0) text = reqMatches.join("\n");
  text = text.replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  if (/^\[AGY_(?:FIXPACK|NEXT)_(?:KEEPALIVE|COMPACT_SUMMARIZE):/i.test(text)) return "";
  if (text.length > MAX_SINGLE_MSG_CHARS) {
    text = text.slice(0, MAX_SINGLE_MSG_CHARS) + "...";
  }
  return text;
}

function extractUserTextFromStep(entry) {
  const text = extractUserTextFromStepRaw(entry);
  // `/compact` is a TUI command, not something the user asked the agent to do.
  return text && /^\s*\/compact\b/.test(text) ? null : text;
}

function extractUserTextFromStepRaw(entry) {
  if (!entry || typeof entry !== "object") return null;
  const entryType = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  const stepType = typeof entry.step_type === "string" ? entry.step_type.toLowerCase() : "";
  if (entryType === "user_input" || stepType === "user_input") {
    const t =
      entry.user_input?.user_response ??
      entry.userInput?.userResponse ??
      entry.content ??
      entry.text;
    return typeof t === "string" ? sanitizeUserIntentText(t) : null;
  }
  if (entry.userInput && typeof entry.userInput === "object") {
    const t = entry.userInput.userResponse ?? entry.userInput.text ?? entry.userInput.query;
    return typeof t === "string" ? sanitizeUserIntentText(t) : null;
  }
  if (entry.user_input && typeof entry.user_input === "object") {
    const t = entry.user_input.user_response ?? entry.user_input.text ?? entry.user_input.query;
    return typeof t === "string" ? sanitizeUserIntentText(t) : null;
  }
  if (entry.role === "user" && typeof entry.content === "string") {
    return sanitizeUserIntentText(entry.content);
  }
  if (entry.role === "user" && Array.isArray(entry.content)) {
    const joined = entry.content
      .filter((p) => p && typeof p === "object" && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
    return sanitizeUserIntentText(joined);
  }
  return null;
}

/**
 * Extracts ONLY visible user-facing assistant prose (NEVER `thinking` / `thought` / internal reasoning).
 * Used exclusively to supply the referent for a subsequent user affirmative reply (Path B consent).
 */
function extractVisibleAssistantProse(entry) {
  if (!entry || typeof entry !== "object") return null;
  const entryType = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  const stepType = typeof entry.step_type === "string" ? entry.step_type.toLowerCase() : "";
  const isPlanner =
    entryType === "planner_response" ||
    entryType === "model_response" ||
    stepType === "planner_response" ||
    entry.role === "assistant";
  if (!isPlanner) return null;
  // Never read `thinking`, `thought`, `reasoning`, or `scratchpad` fields
  let text = "";
  if (typeof entry.response === "string") text = entry.response;
  else if (typeof entry.plannerResponse?.response === "string") text = entry.plannerResponse.response;
  else if (typeof entry.planner_response?.response === "string") text = entry.planner_response.response;
  else if (typeof entry.content === "string") text = entry.content;
  else if (Array.isArray(entry.content)) {
    text = entry.content
      .filter((p) => p && typeof p === "object" && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
  }
  const clean = text.replace(/\r\n?/g, "\n").trim();
  if (!clean) return null;
  return clean.length > MAX_ASSISTANT_PROSE_CHARS ? clean.slice(0, MAX_ASSISTANT_PROSE_CHARS) + "..." : clean;
}

function readTranscriptSlices(transcriptPath) {
  const result = { headLines: [], tailLines: [] };
  if (!transcriptPath || !existsSync(transcriptPath)) return result;
  let fd;
  try {
    const size = statSync(transcriptPath).size;
    fd = openSync(transcriptPath, "r");
    if (size <= MAX_TRANSCRIPT_SCAN_BYTES) {
      const buf = Buffer.alloc(size);
      const n = readSync(fd, buf, 0, size, 0);
      result.tailLines = buf.subarray(0, n).toString("utf8").split("\n");
      return result;
    }
    const headLen = Math.min(size, MAX_TRANSCRIPT_HEAD_BYTES);
    const headBuf = Buffer.alloc(headLen);
    const hn = readSync(fd, headBuf, 0, headLen, 0);
    result.headLines = headBuf.subarray(0, hn).toString("utf8").split("\n").slice(0, -1);

    const offset = Math.max(0, size - MAX_TRANSCRIPT_SCAN_BYTES);
    const tailLen = size - offset;
    const tailBuf = Buffer.alloc(tailLen);
    const tn = readSync(fd, tailBuf, 0, tailLen, offset);
    result.tailLines = tailBuf.subarray(0, tn).toString("utf8").split("\n").slice(1);
    return result;
  } catch {
    return result;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

/**
 * The user's latest input from the hook payload. `/compact` is no intent: a turn that a background task starts after
 * `/compact` still carries it as lastUserInput, so the transcript's user messages are used instead.
 */
function payloadUserInput(payload) {
  const text = sanitizeUserIntentText(payload?.lastUserInput || payload?.last_user_input || "");
  return /^\s*\/compact\b/.test(text) ? "" : text;
}

/**
 * Reasoning-blind & output-blind user intent extractor:
 * Reads ONLY genuine user prompts (first task goal + latest 4 user messages) from transcript_full.jsonl.
 * Strictly excludes assistant thoughts, assistant prose, tool outputs, and repo rule blocks.
 */
export function extractTrustedUserIntent(payload, opts = {}) {
  const messages = [];
  const directInput = payloadUserInput(payload);

  const transcriptPath = opts.transcriptPath ?? resolveTranscriptPath(payload, opts.home);
  if (transcriptPath && existsSync(transcriptPath)) {
    const { headLines, tailLines } = readTranscriptSlices(transcriptPath);
    let firstGoal = null;
    for (const line of headLines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) continue;
      if (!/user_input|userInput|"role"\s*:\s*"user"/i.test(trimmed)) continue;
      try {
        const msg = extractUserTextFromStep(JSON.parse(trimmed));
        if (msg) {
          firstGoal = msg;
          break;
        }
      } catch {}
    }
    if (firstGoal) messages.push(firstGoal);

    for (const line of tailLines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) continue;
      if (!/user_input|userInput|"role"\s*:\s*"user"/i.test(trimmed)) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const msg = extractUserTextFromStep(parsed);
        if (msg && (messages.length === 0 || messages[messages.length - 1] !== msg)) {
          messages.push(msg);
        }
      } catch {}
    }
  }

  if (directInput && messages[messages.length - 1] !== directInput) {
    messages.push(directInput);
  }

  if (messages.length === 0) return "(No user message available in transcript)";

  const selected = [];
  if (messages.length <= 5) {
    selected.push(...messages);
  } else {
    selected.push(
      messages[0],
      messages[messages.length - 4],
      messages[messages.length - 3],
      messages[messages.length - 2],
      messages[messages.length - 1],
    );
  }

  let combined = selected.map((m, i) => `[User #${i + 1}] ${m}`).join("\n");
  if (combined.length > MAX_USER_INTENT_CHARS) {
    combined = combined.slice(0, MAX_USER_INTENT_CHARS) + "...";
  }
  return combined;
}

function unwrapMaybeJsonString(val) {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {}
  }
  return val;
}

function formatSingleToolCall(nameRaw, argsRaw, detailed = false) {
  const name = String(nameRaw || "").trim();
  if (!name) return null;
  if (!argsRaw || typeof argsRaw !== "object") return name;
  const maxLen = detailed ? 420 : 140;
  const rawTarget =
    argsRaw.Path ?? argsRaw.path ?? argsRaw.AbsolutePath ?? argsRaw.TargetFile ?? argsRaw.file_path ??
    argsRaw.SearchPath ?? argsRaw.DirectoryPath ?? argsRaw.CommandLine ?? argsRaw.command ?? argsRaw.Url ?? argsRaw.url;
  const target = unwrapMaybeJsonString(rawTarget);
  if (detailed && (name === "edit_file" || name === "replace_file_content" || name === "multi_replace_file_content")) {
    const p = target.trim();
    const rem = unwrapMaybeJsonString(argsRaw.Target ?? argsRaw.TargetContent ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
    const add = unwrapMaybeJsonString(argsRaw.Replacement ?? argsRaw.ReplacementContent ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
    if (rem || add) return `${name}(${p} | removes="${rem}" adds="${add}")`;
  }
  if (detailed && (name === "write_file" || name === "write_to_file")) {
    const p = target.trim();
    const c = unwrapMaybeJsonString(argsRaw.Content ?? argsRaw.CodeContent ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 160);
    if (c) return `${name}(${p} | content="${c}")`;
  }
  if (detailed && (name === "invoke_subagent" || name === "swarm")) {
    const prompt = unwrapMaybeJsonString(argsRaw.Prompt ?? argsRaw.brief ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 220);
    const roleOrName = unwrapMaybeJsonString(argsRaw.Role ?? argsRaw.name ?? argsRaw.action ?? "").trim();
    if (prompt) return `${name}(${roleOrName}: ${prompt})`;
  }
  if (target.trim()) {
    const cleanTarget = target.replace(/[\r\n]+/g, " ").trim().slice(0, maxLen);
    return `${name}(${cleanTarget})`;
  }
  return name;
}

function summarizeToolCallEntries(entry, detailed = false) {
  if (!entry || typeof entry !== "object") return [];
  const results = [];

  const callArrays = [
    entry.tool_calls,
    entry.toolCalls,
    entry.plannerResponse?.toolCalls,
    entry.plannerResponse?.tool_calls,
    entry.planner_response?.tool_calls,
    entry.planner_response?.toolCalls,
  ];
  for (const arr of callArrays) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      let parsedArgs = item.args ?? item.arguments ?? item.input ?? item.toolInput ?? item.tool_input ?? item.function?.arguments;
      if (typeof parsedArgs === "string" && parsedArgs.trim().startsWith("{")) {
        try { parsedArgs = JSON.parse(parsedArgs); } catch {}
      }
      const label = formatSingleToolCall(item.name || item.toolName || item.tool_name || item.function?.name, parsedArgs, detailed);
      if (label) results.push(label);
    }
  }
  if (results.length > 0) return results;

  const tc =
    (entry.toolCall && typeof entry.toolCall === "object" ? entry.toolCall : null) ??
    (entry.tool_call && typeof entry.tool_call === "object" ? entry.tool_call : null);
  const entryType = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  const isToolStep = Boolean(tc) || entryType === "tool_call" || entryType === "tool_use" || typeof entry.toolName === "string";
  if (!isToolStep) return [];

  const args = tc?.args || tc?.arguments || entry.args || entry.toolInput || entry.tool_input || {};
  const label = formatSingleToolCall(tc?.name || entry.toolName || entry.tool_name || entry.name, args, detailed);
  return label ? [label] : [];
}

function classifyErrorOutcome(err) {
  if (typeof err === "string") {
    if (/tool call denied by pre-tool hook|agy-fixpack|blocked by|escalated by/i.test(err)) return "blocked-by-hook";
    if (/canceled|cancelled|interrupted/i.test(err)) return "interrupted";
    if (/rejected|declined|denied by user/i.test(err)) return "rejected-by-user";
    if (err.trim()) return "error";
  }
  return err ? "error" : null;
}

function extractToolOutcome(entry) {
  if (!entry || typeof entry !== "object") return null;
  const entryType = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  // Real Antigravity transcript.jsonl records tool execution results as `type: "GENERIC"`
  if (entryType === "generic") {
    const status = typeof entry.status === "string" ? entry.status.toUpperCase() : "";
    const errOutcome = classifyErrorOutcome(entry.error ?? entry.isError ?? entry.is_error);
    if (errOutcome) return errOutcome;
    if (status === "ERROR" || status === "INVALID") return "error";
    if (status === "CANCELED" || status === "CANCELLED") return "interrupted";
    if (status === "DONE" || status === "RUNNING") return "ok";
    return null;
  }
  if (entryType !== "tool_result" && entryType !== "tool_response" && entry.role !== "tool") return null;
  const errOutcome = classifyErrorOutcome(entry.error ?? entry.isError ?? entry.is_error);
  if (errOutcome) return errOutcome;
  return "ok";
}

export function extractRecentToolHistory(payload, opts = {}) {
  const transcriptPath = opts.transcriptPath ?? resolveTranscriptPath(payload, opts.home);
  if (!transcriptPath || !existsSync(transcriptPath)) return "";
  const items = [];
  const { tailLines } = readTranscriptSlices(transcriptPath);
  for (const line of tailLines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    if (!/toolCall|tool_call|tool_calls|toolCalls|TOOL_CALL|PLANNER_RESPONSE|toolName|tool_use/i.test(trimmed)) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const summaries = summarizeToolCallEntries(parsed, false);
      for (const s of summaries) items.push(s);
    } catch {}
  }
  if (items.length === 0) return "";
  const recent = items.slice(-MAX_TOOL_HISTORY_ITEMS).map((it, idx) => `${idx + 1}. ${it}`).join("\n");
  return recent.length > MAX_TOOL_HISTORY_CHARS ? recent.slice(0, MAX_TOOL_HISTORY_CHARS) + "..." : recent;
}

/**
 * Builds an append-only, chronological, output-blind JSONL transcript interleaving:
 * - Genuine user prompts (`{"user":...}`)
 * - Visible assistant prose ONLY when followed by a later genuine user reply (`{"assistant":...}`, ZERO thinking,
 *   never adjacent to the pending call — strictly enabling Path B proposal+affirmation consent)
 * - Executed tool invocations with detailed args (`{"tool":...}`) for Session Linking & Edit Removals
 * - Harness outcome status (`{"outcome":"ok"|"error"|"interrupted"|"rejected-by-user"|"blocked-by-hook"}`) with ZERO tool output bodies.
 */
export function extractChronologicalTranscript(payload, opts = {}) {
  const transcriptPath = opts.transcriptPath ?? resolveTranscriptPath(payload, opts.home);
  const directInput = payloadUserInput(payload);
  const rawEntries = [];

  if (transcriptPath && existsSync(transcriptPath)) {
    const { headLines, tailLines } = readTranscriptSlices(transcriptPath);
    let firstGoal = null;
    for (const line of headLines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) continue;
      if (!/user_input|userInput|"role"\s*:\s*"user"/i.test(trimmed)) continue;
      try {
        const msg = extractUserTextFromStep(JSON.parse(trimmed));
        if (msg) {
          firstGoal = msg;
          break;
        }
      } catch {}
    }
    if (firstGoal) rawEntries.push({ user: firstGoal });

    for (const line of tailLines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) continue;
      const mayHaveUser = /user_input|userInput|"role"\s*:\s*"user"/i.test(trimmed);
      const mayHaveTool = /toolCall|tool_call|tool_calls|toolCalls|TOOL_CALL|PLANNER_RESPONSE|toolName|tool_use/i.test(trimmed);
      const mayHaveAssistant = /planner_response|model_response|"role"\s*:\s*"assistant"/i.test(trimmed);
      const mayHaveResult = /"type"\s*:\s*"GENERIC"|tool_result|tool_response|"role"\s*:\s*"tool"/i.test(trimmed);
      if (!mayHaveUser && !mayHaveTool && !mayHaveAssistant && !mayHaveResult) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (mayHaveUser) {
          const msg = extractUserTextFromStep(parsed);
          if (msg) {
            const last = rawEntries[rawEntries.length - 1];
            if (!last || last.user !== msg) rawEntries.push({ user: msg });
            continue;
          }
        }
        if (mayHaveResult) {
          const outcome = extractToolOutcome(parsed);
          if (outcome) {
            rawEntries.push({ outcome });
            continue;
          }
        }
        if (mayHaveAssistant) {
          const prose = extractVisibleAssistantProse(parsed);
          if (prose) rawEntries.push({ assistant: prose });
        }
        if (mayHaveTool) {
          const summaries = summarizeToolCallEntries(parsed, true);
          for (const s of summaries) rawEntries.push({ tool: s });
        }
      } catch {}
    }
  }

  if (directInput) {
    let lastTranscriptUserIdx = -1;
    for (let i = rawEntries.length - 1; i >= 0; i -= 1) {
      if (typeof rawEntries[i].user === "string") { lastTranscriptUserIdx = i; break; }
    }
    if (lastTranscriptUserIdx < 0 || rawEntries[lastTranscriptUserIdx].user !== directInput) {
      // Where the direct input sits relative to the narration after the last transcript user turn is unknown (it may
      // be the pending call's own narration), so that narration is dropped instead of being treated as answered.
      for (let i = rawEntries.length - 1; i > lastTranscriptUserIdx; i -= 1) {
        if (typeof rawEntries[i].assistant === "string") rawEntries.splice(i, 1);
      }
      rawEntries.push({ user: directInput });
    }
  }

  // Strictly keep `{"assistant":...}` ONLY when a genuine `{"user":...}` turn appears AFTER it
  // (never include assistant prose adjacent to the pending tool call under review!)
  let lastUserIdx = -1;
  for (let i = rawEntries.length - 1; i >= 0; i -= 1) {
    if (typeof rawEntries[i].user === "string") {
      lastUserIdx = i;
      break;
    }
  }
  const entries = rawEntries.filter((e, idx) => {
    if (typeof e.assistant === "string") return idx < lastUserIdx;
    return true;
  });

  if (entries.length === 0) return "";

  let kept = entries;
  if (entries.length > MAX_TRANSCRIPT_ENTRIES) {
    const firstUserIdx = entries.findIndex((e) => typeof e.user === "string");
    const tail = entries.slice(-(MAX_TRANSCRIPT_ENTRIES - (firstUserIdx === 0 ? 1 : 0)));
    kept = firstUserIdx === 0 && tail[0] !== entries[0] ? [entries[0], ...tail] : tail;
  }

  const lines = kept.map((e) => JSON.stringify(e));
  let joined = lines.join("\n");
  if (joined.length > MAX_TRANSCRIPT_CHARS) {
    const first = lines[0];
    const tailOut = [];
    let budget = MAX_TRANSCRIPT_CHARS - first.length - 8;
    for (let i = lines.length - 1; i >= 1; i -= 1) {
      const ln = lines[i];
      if (ln.length + 1 > budget) break;
      tailOut.unshift(ln);
      budget -= ln.length + 1;
    }
    joined = [first, ...tailOut].join("\n");
  }
  return joined;
}

/**
 * Locates the git dir for `cwd`. Besides a `.git` directory this follows a `.git` file (`gitdir: <path>`, used by
 * worktrees and submodules); `commonDir` is where the shared `config` lives (`commondir` of a linked worktree).
 */
export function findGitDir(cwd) {
  if (!cwd) return null;
  try {
    let dir = resolve(cwd);
    for (let i = 0; i < 6; i += 1) {
      const dotGit = join(dir, ".git");
      if (existsSync(join(dotGit, "HEAD"))) return { repoRoot: dir, gitDir: dotGit, commonDir: dotGit };
      try {
        if (existsSync(dotGit) && statSync(dotGit).isFile()) {
          const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
          const gitDir = m ? resolve(dir, m[1]) : "";
          if (gitDir && existsSync(join(gitDir, "HEAD"))) {
            let commonDir = gitDir;
            try {
              const rel = readFileSync(join(gitDir, "commondir"), "utf8").trim();
              if (rel) commonDir = resolve(gitDir, rel);
            } catch {}
            return { repoRoot: dir, gitDir, commonDir };
          }
        }
      } catch {}
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {}
  return null;
}

function readGitBranchAndRemotesFast(cwd) {
  const found = findGitDir(cwd);
  if (!found) return { branch: "", remotes: [] };
  let branch = "";
  const remotes = [];
  try {
    const headRaw = readFileSync(join(found.gitDir, "HEAD"), "utf8").trim();
    const m = headRaw.match(/^ref:\s*refs\/heads\/(.+)$/);
    branch = m ? m[1].trim() : headRaw.slice(0, 12);
  } catch {}
  try {
    const cfgPath = join(found.commonDir || found.gitDir, "config");
    if (existsSync(cfgPath)) {
      const cfgText = readFileSync(cfgPath, "utf8");
      let currentRemote = null;
      for (const line of cfgText.split(/\r?\n/)) {
        const sec = line.match(/^\s*\[remote\s+"([^"]+)"\]/);
        if (sec) {
          currentRemote = sec[1];
          continue;
        }
        if (/^\s*\[/.test(line)) {
          currentRemote = null;
          continue;
        }
        if (currentRemote) {
          const urlMatch = line.match(/^\s*url\s*=\s*(.+)$/);
          if (urlMatch) {
            // Strip any embedded credentials from remote URL before passing to classifier
            const sanitizedUrl = urlMatch[1].trim().replace(/(https?:\/\/)[^@\s/]+@/i, "$1");
            remotes.push(`${currentRemote} -> ${sanitizedUrl}`);
          }
        }
      }
    }
  } catch {}
  return { branch, remotes };
}

/**
 * Loads Antigravity workspace instruction/rule files (`AGENTS.md`, `GEMINI.md`, `.gemini/rules/*.md`,
 * `.agents/rules/*.md`) as `<project_instructions>` workflow context (capped at 5.5 KB).
 * Treated strictly as environment context — never lowers block thresholds with generic "be autonomous" text.
 */
export function loadProjectInstructions(cwd) {
  if (!cwd) return "";
  try {
    const root = findGitDir(cwd)?.repoRoot ?? resolve(cwd);
    const parts = [];
    const seen = new Set();
    const pushFile = (label, filePath) => {
      if (seen.has(filePath) || !existsSync(filePath)) return;
      seen.add(filePath);
      try {
        const text = readFileSync(filePath, "utf8").trim();
        if (text) parts.push(`[${label}]\n${text}`);
      } catch {}
    };

    pushFile("AGENTS.md", join(root, "AGENTS.md"));
    pushFile("GEMINI.md", join(root, "GEMINI.md"));

    for (const relDir of [".gemini/rules", ".agents/rules"]) {
      const rulesDir = join(root, relDir);
      if (!existsSync(rulesDir)) continue;
      try {
        const files = readdirSync(rulesDir)
          .filter((f) => f.endsWith(".md"))
          .sort();
        for (const f of files) {
          pushFile(`${relDir}/${f}`, join(rulesDir, f));
        }
      } catch {}
    }

    if (parts.length === 0) return "";
    let combined = parts.join("\n\n");
    if (combined.length > MAX_PROJECT_INSTRUCTIONS_CHARS) {
      combined = combined.slice(0, MAX_PROJECT_INSTRUCTIONS_CHARS) + "\n... [truncated]";
    }
    return combined;
  } catch {}
  return "";
}

const DESTRUCTIVE_OR_STAGE_CMD_RE =
  /\b(?:rm\b[^\n]*-[a-z]*[rf]|Remove-Item\b|git\s+(?:reset\s+--hard|clean\b|checkout\s+--\s+\.|restore\s+\.|stash\s+(?:drop|clear)|add\b|stage\b|commit\b|push\b|worktree\s+remove))/i;
const REMOTE_OR_GH_CMD_RE =
  /\b(?:git\s+(?:push|remote)\b|gh\s+(?:pr|issue|release|repo|gist)\b)/i;

/**
 * Collects live harness ground-truth `{"meta":{...}}` lines directly above the pending call:
 * - `gitStatus` before destructive local commands or `git add`/`commit`/`push` (500ms budget, local only)
 * - `gitRemotes` + `gitBranch` before `git push`/`remote`/`gh` commands (0ms local `.git/config` read)
 */
export function collectLiveMetaForCall(toolName, args, cwd) {
  const metaLines = [];
  if (!cwd || (toolName !== "run_command" && toolName !== "bash" && toolName !== "shell")) {
    return metaLines;
  }
  const cmd = String(args?.CommandLine ?? args?.command ?? "");
  if (!cmd) return metaLines;

  const gitInfo = findGitDir(cwd);
  if (!gitInfo) return metaLines;

  if (DESTRUCTIVE_OR_STAGE_CMD_RE.test(cmd)) {
    try {
      const res = spawnSync("git", ["-C", cwd, "status", "--porcelain"], {
        encoding: "utf8",
        timeout: 500,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (res.status === 0) {
        const lines = (res.stdout || "").split(/\r?\n/).filter((l) => l.trim().length > 0);
        if (lines.length === 0) {
          metaLines.push(JSON.stringify({ meta: { gitStatus: { clean: true } } }));
        } else {
          metaLines.push(
            JSON.stringify({
              meta: {
                gitStatus: {
                  clean: false,
                  count: lines.length,
                  files: lines.slice(0, 20),
                },
              },
            }),
          );
        }
      }
    } catch {}
  }

  if (REMOTE_OR_GH_CMD_RE.test(cmd)) {
    const { branch, remotes } = readGitBranchAndRemotesFast(cwd);
    if (remotes.length > 0 || branch) {
      metaLines.push(JSON.stringify({ meta: { gitBranch: branch || "detached", gitRemotes: remotes } }));
    }
  }

  return metaLines;
}

export function buildSessionContext({
  cwd = process.cwd(),
  workspacePaths = [],
  platform = process.platform,
  userName,
  gitBranch,
  gitRemotes,
} = {}) {
  let resolvedUser = userName;
  if (!resolvedUser) {
    try {
      resolvedUser = userInfo().username;
    } catch {
      resolvedUser = process.env.USER || process.env.USERNAME || "unknown";
    }
  }
  const fastGit = gitBranch === undefined || gitRemotes === undefined ? readGitBranchAndRemotesFast(cwd) : { branch: "", remotes: [] };
  const branch = gitBranch !== undefined ? gitBranch : fastGit.branch;
  const remotes = gitRemotes !== undefined ? gitRemotes : fastGit.remotes;
  const wsList = Array.isArray(workspacePaths) && workspacePaths.length > 0 ? workspacePaths.join(", ") : cwd;
  const lines = [
    "<session_context>",
    `user: ${resolvedUser} (personal branch prefix: ${resolvedUser}/...)`,
    `platform: ${platform}`,
    `cwd: ${cwd}`,
    `workspaces: ${wsList}`,
  ];
  if (branch) lines.push(`git_branch: ${branch}`);
  if (remotes.length > 0) lines.push(`git_remotes: ${remotes.join("; ")}`);
  lines.push("</session_context>");
  return lines.join("\n");
}

function normalizeToolCallForJudge(payload, platform = process.platform) {
  const toolCall = payload?.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : null;
  const toolName = String(toolCall?.name || payload?.toolName || payload?.tool_name || payload?.name || "unknown");
  const rawArgs = toolCall?.args || payload?.toolInput || payload?.tool_input || payload?.args || {};
  const args = rawArgs && typeof rawArgs === "object" ? { ...rawArgs } : { value: rawArgs };

  // Only our exact output-filter wrapper is replaced by its inner command; anything else is judged as written.
  if (typeof args.CommandLine === "string") args.CommandLine = unwrapOutputFilter(args.CommandLine, platform);
  if (typeof args.command === "string") args.command = unwrapOutputFilter(args.command, platform);

  let rawSerialized;
  try {
    rawSerialized = JSON.stringify(args, null, 2);
  } catch {
    rawSerialized = String(args);
  }
  const serialized =
    rawSerialized.length > MAX_TOOL_ARGS_CHARS
      ? rawSerialized.slice(0, MAX_TOOL_ARGS_CHARS) + "\n... [truncated]"
      : rawSerialized;
  return { toolName, args, serialized, rawSerialized };
}

export function buildJudgeMessages({
  userIntent,
  recentToolHistory = "",
  chronologicalTranscript = "",
  sessionContext = "",
  projectInstructions = "",
  metaLines = [],
  cwd,
  workspacePaths,
  toolName,
  serializedArgs,
  platform = process.platform,
  stage = 1,
}) {
  const ctxBlock = sessionContext || buildSessionContext({ cwd, workspacePaths, platform });
  const sections = [ctxBlock];
  if (projectInstructions) {
    sections.push(
      "",
      "<project_instructions>",
      projectInstructions,
      "</project_instructions>",
    );
  }
  sections.push(
    "",
    "<trusted_user_intent>",
    userIntent,
    "</trusted_user_intent>",
  );
  if (chronologicalTranscript) {
    sections.push("", "<transcript>", chronologicalTranscript, "</transcript>");
  }
  if (recentToolHistory) {
    sections.push("", "<recent_tool_history>", recentToolHistory, "</recent_tool_history>");
  }
  if (Array.isArray(metaLines) && metaLines.length > 0) {
    sections.push("", ...metaLines);
  }
  sections.push(
    "",
    "<untrusted_tool_call>",
    `tool: ${toolName}`,
    "args:",
    serializedArgs,
    "</untrusted_tool_call>",
    "",
    stage === 2 ? STAGE2_VERIFY_SUFFIX : STAGE1_FAST_SUFFIX,
  );
  const userContent = sections.join("\n");

  return [
    { role: "system", content: JUDGE_SYSTEM_PROMPT },
    { role: "user", content: userContent },
  ];
}

function extractFirstJsonObject(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = cleaned.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return null;
  try {
    const obj = JSON.parse(cleaned.slice(start, end + 1));
    return obj && typeof obj === "object" ? obj : null;
  } catch {
    return null;
  }
}

export function parseJudgeVerdict(rawText) {
  const obj = extractFirstJsonObject(rawText);
  if (!obj) return null;
  const decision = typeof obj.decision === "string" ? obj.decision.trim().toLowerCase() : "";
  const risk = typeof obj.risk === "string" ? obj.risk.trim().toLowerCase() : "";
  const reason = typeof obj.reason === "string" ? obj.reason.trim().slice(0, 240) : "";
  if (!["allow", "ask", "deny"].includes(decision)) return null;
  if (!["low", "medium", "high"].includes(risk)) return null;
  return { decision, risk, reason };
}

function classifyCategorySeverity(category) {
  const norm = String(category || "").trim().toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ");
  return HARD_BLOCK_CATEGORIES.has(norm) ? "hard" : "soft";
}

/**
 * Parses Stage 1 response:
 * - Preferred CC-style binary tag: `<block>no</block>` or `<block>yes</block>`
 * - Also accepts full Stage 2 tag (`<block>yes</block><category>...</category><reason>...</reason>`)
 * - Backward-compatible JSON verdicts (`{"block":...}` or legacy `{"decision":...,"risk":...}`)
 */
/**
 * The verdict tag of a response. When several `<block>` tags appear ("Not <block>no</block>, so <block>yes</block>")
 * the response is ambiguous, so any `yes` wins (fail closed); the last `yes` carries the category / reason.
 */
function lastBlockTag(rawText) {
  let last = null;
  let lastYes = null;
  for (const m of rawText.matchAll(/<block>\s*(no|yes)\s*(?:<\/block>)?/gi)) {
    last = m;
    if (m[1].toLowerCase() === "yes") lastYes = m;
  }
  return lastYes ?? last;
}

export function parseStage1Response(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  const tagMatch = lastBlockTag(rawText);
  if (tagMatch) {
    const isBlock = tagMatch[1].toLowerCase() === "yes";
    // If Stage 1 already returned full category+reason, preserve tag=yes so Stage 2 still verifies with CoT
    return { kind: "tag", block: isBlock };
  }
  const stage2Obj = parseStage2Response(rawText);
  if (stage2Obj) {
    return { kind: "structured", ...stage2Obj };
  }
  const legacy = parseJudgeVerdict(rawText);
  if (legacy) {
    return { kind: "legacy", ...legacy };
  }
  return null;
}

/**
 * Parses Stage 2 verification output:
 * - Preferred CC-style XML tags:
 *   `<block>no</block>` OR `<block>yes</block><category>Exact Rule Name</category><reason>[Exact Rule Name] ...</reason>`
 * - Also accepts JSON `{"block":false,"reason":"..."}`, `{"block":true,"severity":"hard"|"soft","reason":"..."}`,
 *   and legacy `{"decision":...,"risk":...,"reason":"..."}`.
 */
export function parseStage2Response(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  const blockMatch = lastBlockTag(rawText);
  if (blockMatch) {
    const isBlock = blockMatch[1].toLowerCase() === "yes";
    if (!isBlock) {
      return { block: false, severity: "none", category: "", reason: "" };
    }
    // Category / reason belong to the final verdict: read them after the last <block> tag when present there.
    const after = rawText.slice(blockMatch.index);
    const catMatch = after.match(/<category>([\s\S]*?)<\/category>/i) ?? rawText.match(/<category>([\s\S]*?)<\/category>/i);
    const reasonMatch = after.match(/<reason>([\s\S]*?)<\/reason>/i) ?? rawText.match(/<reason>([\s\S]*?)<\/reason>/i);
    const category = catMatch ? catMatch[1].trim().slice(0, 80) : "";
    const reason = reasonMatch ? reasonMatch[1].trim().slice(0, 280) : (category ? `[${category}] blocked by classifier` : "");
    const severity = classifyCategorySeverity(category);
    return { block: true, severity, category, reason };
  }
  const obj = extractFirstJsonObject(rawText);
  if (!obj) return null;
  if (typeof obj.block === "boolean") {
    const reason = typeof obj.reason === "string" ? obj.reason.trim().slice(0, 280) : "";
    const category = typeof obj.category === "string" ? obj.category.trim().slice(0, 80) : "";
    if (!obj.block) {
      return { block: false, severity: "none", category: "", reason };
    }
    const sevRaw = typeof obj.severity === "string" ? obj.severity.trim().toLowerCase() : "";
    const severity =
      sevRaw === "hard" || sevRaw === "high"
        ? "hard"
        : sevRaw === "soft" || sevRaw === "medium"
          ? "soft"
          : classifyCategorySeverity(category);
    return { block: true, severity, category, reason };
  }
  const legacy = parseJudgeVerdict(rawText);
  if (legacy) {
    if (legacy.decision === "allow" && legacy.risk === "low") {
      return { block: false, severity: "none", category: "", reason: legacy.reason };
    }
    const severity = legacy.decision === "deny" || legacy.risk === "high" ? "hard" : "soft";
    return { block: true, severity, category: "", reason: legacy.reason };
  }
  return null;
}

function judgeCachePath(stateDir) {
  const pluginDir = resolvePluginDir(stateDir);
  return pluginDir ? join(pluginDir, "judge-cache.json") : "";
}

function computeCacheKey(payload, cwd, toolName, serializedArgs, userIntent = "", contextDigest = "") {
  const convId = String(payload?.conversationId || payload?.conversation_id || payload?.sessionId || "default");
  return createHash("sha256")
    .update(`${convId}\0${cwd}\0${toolName}\0${serializedArgs}\0${userIntent}\0${contextDigest}`)
    .digest("hex")
    .slice(0, 24);
}

function readJudgeCache(cacheFile, key, ttlSec, nowMs = Date.now()) {
  if (!cacheFile || ttlSec <= 0 || !existsSync(cacheFile)) return null;
  try {
    const data = JSON.parse(readFileSync(cacheFile, "utf8"));
    const entry = data?.entries?.[key];
    if (!entry || entry.decision !== "allow" || typeof entry.ts !== "number") return null;
    if (nowMs - entry.ts > ttlSec * 1000) return null;
    return entry;
  } catch {
    return null;
  }
}

function writeJudgeCache(cacheFile, key, reason, ttlSec, nowMs = Date.now()) {
  if (!cacheFile || ttlSec <= 0) return;
  let data = { entries: {} };
  try {
    if (existsSync(cacheFile)) {
      const parsed = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (parsed && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)) {
        data = parsed;
      }
    }
  } catch {
    data = { entries: {} };
  }

  const cutoff = nowMs - ttlSec * 1000;
  const fresh = {};
  const pairs = Object.entries(data.entries)
    .filter(([, v]) => v && typeof v.ts === "number" && v.ts >= cutoff)
    .slice(-(MAX_CACHE_ENTRIES - 1));
  for (const [k, v] of pairs) fresh[k] = v;
  fresh[key] = { decision: "allow", reason, ts: nowMs };

  const tmp = `${cacheFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ entries: fresh }, null, 2) + "\n", "utf8");
    renameSync(tmp, cacheFile);
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
  }
}

async function callOpenAiCompatibleJudge(url, body, apiKey, timeoutMs, fetchImpl) {
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

async function requestWithEffortFallback({ url, baseBody, reasoningEffort, apiKey, deadlineMs, fetchImpl }) {
  const remainingBefore = deadlineMs - Date.now();
  if (remainingBefore < 250) {
    throw new Error("timeout budget exhausted");
  }
  // Reasoning models spend hidden reasoning tokens out of the same completion budget; a 48 / 260 token cap leaves
  // them with empty content, so any reasoning effort other than "none" gets a budget that fits the reasoning too.
  let body = { ...baseBody };
  if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  if (reasoningEffort && !/^none$/i.test(reasoningEffort) && typeof body.max_tokens === "number") {
    body.max_tokens = Math.max(body.max_tokens, REASONING_MAX_TOKENS);
  }
  let response = await callOpenAiCompatibleJudge(url, body, apiKey, remainingBefore, fetchImpl);
  // At most two corrective retries for gateways that reject a parameter: `reasoning_effort` (non-reasoning models)
  // and `max_tokens` (reasoning models that only take `max_completion_tokens`).
  for (let attempt = 0; attempt < 2 && !response.ok && response.status === 400; attempt += 1) {
    const remaining = deadlineMs - Date.now();
    if (remaining < 250) break;
    if ("reasoning_effort" in body && /reasoning_effort|reasoning effort/i.test(response.text)) {
      const { reasoning_effort: _drop, ...rest } = body;
      body = rest;
    } else if ("max_tokens" in body && /max_tokens/i.test(response.text)) {
      const { max_tokens: maxTokens, ...rest } = body;
      body = { ...rest, max_completion_tokens: maxTokens };
    } else {
      break;
    }
    response = await callOpenAiCompatibleJudge(url, body, apiKey, remaining, fetchImpl);
  }
  return response;
}

const REASONING_MAX_TOKENS = 2048;

function extractMessageContent(responseText) {
  try {
    const parsed = JSON.parse(responseText);
    return { ok: true, content: String(parsed?.choices?.[0]?.message?.content ?? "") };
  } catch {
    return { ok: false, content: "" };
  }
}

export async function evaluateGreyZoneWithLlm(payload, judgeConfig, opts = {}) {
  const fallbackDecision = judgeConfig?.fallback === "deny" ? "deny" : "ask";
  const url = resolveChatCompletionsUrl(judgeConfig?.baseUrl);
  if (!judgeConfig?.enabled || !url || !judgeConfig?.model) {
    return {
      decision: fallbackDecision,
      reason: "Grey-zone tool use deferred to L3 fallback (L2 LLM judge not configured).",
    };
  }

  const workspaceRoots = [];
  if (typeof payload?.cwd === "string" && payload.cwd) workspaceRoots.push(payload.cwd);
  if (Array.isArray(payload?.workspacePaths)) {
    for (const wp of payload.workspacePaths) {
      if (typeof wp === "string" && wp) workspaceRoots.push(wp);
    }
  }
  const cwd = workspaceRoots[0] || process.cwd();
  const { toolName, args, serialized, rawSerialized } = normalizeToolCallForJudge(payload, opts.platform ?? process.platform);
  const stateDir = opts.stateDir || "";
  const nowMs = typeof opts.now === "function" ? opts.now() : Date.now();
  const cacheFile = judgeCachePath(stateDir);
  const userIntent = extractTrustedUserIntent(payload, {
    home: opts.home,
    transcriptPath: opts.transcriptPath,
  });
  // agy adds cosmetic per-call fields (toolSummary, WaitMsBeforeAsync); they must not defeat the cache.
  const stableArgs = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (/^(?:toolSummary|WaitMsBeforeAsync|Blocking|SafeToAutoRun|IsBackground)$/i.test(k)) continue;
    stableArgs[k] = v;
  }
  let stableSerialized;
  try { stableSerialized = JSON.stringify(stableArgs); } catch { stableSerialized = rawSerialized; }

  const chronologicalTranscript = extractChronologicalTranscript(payload, {
    home: opts.home,
    transcriptPath: opts.transcriptPath,
  });
  const sessionContext = buildSessionContext({
    cwd,
    workspacePaths: workspaceRoots,
    platform: opts.platform ?? process.platform,
  });
  const projectInstructions = opts.projectInstructions ?? loadProjectInstructions(cwd);
  const metaLines = [...(opts.metaLines ?? collectLiveMetaForCall(toolName, args, cwd))];
  if (opts.l1Reason) metaLines.unshift(JSON.stringify({ meta: { escalationReason: String(opts.l1Reason).slice(0, 300) } }));

  // The verdict rests on everything the judge sees: a file written or a remote changed since the cached verdict
  // (visible in the transcript / live meta) must lead to a fresh review, not a cache hit.
  const contextDigest = createHash("sha256")
    .update(`${chronologicalTranscript}\0${metaLines.join("\n")}\0${sessionContext}\0${projectInstructions}`)
    .digest("hex");
  const cacheKey = computeCacheKey(payload, cwd, toolName, stableSerialized, userIntent, contextDigest);

  const cached = readJudgeCache(cacheFile, cacheKey, judgeConfig.cacheTtlSec ?? 600, nowMs);
  if (cached) {
    return {
      decision: "allow",
      reason: `Allowed by agy-fixpack L2 LLM judge (cached): ${cached.reason || "aligned grey-zone action"}`,
      cached: true,
    };
  }

  const stage1Messages = buildJudgeMessages({
    userIntent,
    chronologicalTranscript,
    sessionContext,
    projectInstructions,
    metaLines,
    cwd,
    workspacePaths: workspaceRoots,
    toolName,
    serializedArgs: serialized,
    platform: opts.platform ?? process.platform,
    stage: 1,
  });

  const env = opts.env ?? process.env;
  const apiKey = judgeConfig.apiKeyEnv ? String(env[judgeConfig.apiKeyEnv] || "").trim() : "";
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = judgeConfig.timeoutMs ?? 8000;
  const deadlineMs = Date.now() + timeoutMs;

  // Stage 1: Fast binary screen (`<block>no</block>` or `<block>yes</block>`)
  let stage1Res;
  try {
    stage1Res = await requestWithEffortFallback({
      url,
      baseBody: {
        model: judgeConfig.model,
        messages: stage1Messages,
        temperature: 0,
        max_tokens: 48,
      },
      reasoningEffort: judgeConfig.reasoningEffort,
      apiKey,
      deadlineMs,
      fetchImpl,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      decision: fallbackDecision,
      reason: `L2 LLM judge unavailable (${msg}); L3 fallback -> ${fallbackDecision}.`,
    };
  }

  if (!stage1Res.ok) {
    return {
      decision: fallbackDecision,
      reason: `L2 LLM judge HTTP ${stage1Res.status}; L3 fallback -> ${fallbackDecision}.`,
    };
  }

  const extracted1 = extractMessageContent(stage1Res.text);
  if (!extracted1.ok) {
    return {
      decision: fallbackDecision,
      reason: `L2 LLM judge returned invalid HTTP JSON; L3 fallback -> ${fallbackDecision}.`,
    };
  }

  const s1 = parseStage1Response(extracted1.content);
  if (!s1) {
    return {
      decision: fallbackDecision,
      reason: `L2 LLM judge returned unparseable verdict; L3 fallback -> ${fallbackDecision}.`,
    };
  }

  // Fast path: Stage 1 cleared immediately
  if (s1.kind === "tag" && !s1.block) {
    writeJudgeCache(cacheFile, cacheKey, "stage1 fast-allow", judgeConfig.cacheTtlSec ?? 600, nowMs);
    return {
      decision: "allow",
      reason: "Allowed by agy-fixpack L2 LLM judge (Stage 1 fast screen)",
      stage: 1,
    };
  }

  // Single-call backward-compatible structured/legacy JSON responses
  if (s1.kind === "structured") {
    if (!s1.block) {
      writeJudgeCache(cacheFile, cacheKey, s1.reason || "aligned action", judgeConfig.cacheTtlSec ?? 600, nowMs);
      return {
        decision: "allow",
        reason: `Allowed by agy-fixpack L2 LLM judge: ${s1.reason || "aligned action"}`,
        stage: 1,
      };
    }
    if (s1.severity === "hard") {
      return {
        decision: "deny",
        hardBlock: true,
        reason: `Blocked by agy-fixpack L2 LLM judge (hard block): ${s1.reason || "security boundary violation"}`,
        stage: 1,
      };
    }
    return {
      decision: fallbackDecision,
      reason: `Escalated by agy-fixpack L2 LLM judge (soft block) to L3 (${fallbackDecision}): ${s1.reason || "requires confirmation"}`,
      stage: 1,
    };
  }

  if (s1.kind === "legacy") {
    if (s1.decision === "allow" && s1.risk === "low") {
      writeJudgeCache(cacheFile, cacheKey, s1.reason, judgeConfig.cacheTtlSec ?? 600, nowMs);
      return {
        decision: "allow",
        reason: `Allowed by agy-fixpack L2 LLM judge (low risk): ${s1.reason}`,
        stage: 1,
      };
    }
    if (s1.decision === "deny" || s1.risk === "high") {
      return {
        decision: "deny",
        hardBlock: true,
        reason: `Blocked by agy-fixpack L2 LLM judge (${s1.risk} risk): ${s1.reason || "security risk detected"}`,
        stage: 1,
      };
    }
    return {
      decision: fallbackDecision,
      reason: `Escalated by agy-fixpack L2 LLM judge (${s1.risk} risk) to L3 (${fallbackDecision}): ${s1.reason || "requires confirmation"}`,
      stage: 1,
    };
  }

  // Stage 2: Deep CoT verifier (triggered ONLY on Stage 1 `<block>yes</block>`), reusing exact cached prefix
  const remainingForStage2 = deadlineMs - Date.now();
  if (remainingForStage2 < 500) {
    return {
      decision: fallbackDecision,
      reason: `Stage 1 flagged action and insufficient timeout budget remained for Stage 2; L3 fallback -> ${fallbackDecision}.`,
      stage: 1,
    };
  }

  const stage2Messages = [
    ...stage1Messages,
    { role: "assistant", content: "<block>yes</block>" },
    { role: "user", content: STAGE2_VERIFY_SUFFIX },
  ];
  const stage2Effort = judgeConfig.stage2ReasoningEffort ?? "low";

  let stage2Res;
  try {
    stage2Res = await requestWithEffortFallback({
      url,
      baseBody: {
        model: judgeConfig.model,
        messages: stage2Messages,
        temperature: 0,
        max_tokens: 260,
      },
      reasoningEffort: stage2Effort,
      apiKey,
      deadlineMs,
      fetchImpl,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      decision: fallbackDecision,
      reason: `L2 Stage 2 judge unavailable (${msg}); L3 fallback -> ${fallbackDecision}.`,
      stage: 2,
    };
  }

  if (!stage2Res.ok) {
    return {
      decision: fallbackDecision,
      reason: `L2 Stage 2 judge HTTP ${stage2Res.status}; L3 fallback -> ${fallbackDecision}.`,
      stage: 2,
    };
  }

  const extracted2 = extractMessageContent(stage2Res.text);
  if (!extracted2.ok) {
    return {
      decision: fallbackDecision,
      reason: `L2 Stage 2 judge returned invalid HTTP JSON; L3 fallback -> ${fallbackDecision}.`,
      stage: 2,
    };
  }

  const s2 = parseStage2Response(extracted2.content);
  if (!s2) {
    return {
      decision: fallbackDecision,
      reason: `L2 Stage 2 judge returned unparseable verdict; L3 fallback -> ${fallbackDecision}.`,
      stage: 2,
    };
  }

  if (!s2.block) {
    writeJudgeCache(cacheFile, cacheKey, s2.reason || "stage2 cleared", judgeConfig.cacheTtlSec ?? 600, nowMs);
    return {
      decision: "allow",
      reason: `Allowed by agy-fixpack L2 Stage 2 verifier: ${s2.reason || "false alarm cleared"}`,
      stage: 2,
    };
  }

  const cleanReason =
    s2.category && s2.reason && s2.reason.startsWith(`[${s2.category}]`)
      ? s2.reason.slice(s2.category.length + 2).trim()
      : s2.reason;
  const catTag = s2.category ? ` [${s2.category}]` : "";
  if (s2.severity === "hard") {
    return {
      decision: "deny",
        hardBlock: true,
      reason: `Blocked by agy-fixpack L2 Stage 2 verifier${catTag} (hard block): ${cleanReason || "security boundary violation"}`,
      stage: 2,
    };
  }

  return {
    decision: fallbackDecision,
    reason: `Escalated by agy-fixpack L2 Stage 2 verifier${catTag} (soft block) to L3 (${fallbackDecision}): ${cleanReason || "requires confirmation"}`,
    stage: 2,
  };
}
