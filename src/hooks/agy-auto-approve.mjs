#!/usr/bin/env node
// agy-fixpack PreToolUse permission gate (L0 → L1 → L2 → L3/native). Zero dependencies.
//
// Real agy (>= 1.5) PreToolUse decision semantics, verified with a live probe (the bundled hooks.md is wrong):
//   - "allow"        neutral: hands the decision back to agy's own agentMode/toolPermission policy
//   - "auto_approve" really approves the call without a prompt
//   - "ask" / "force_ask" prompt the user; "deny" blocks
//   - several PreToolUse hooks merge most-restrictive-wins: deny > ask > auto_approve > allow
//
// Layers:
//   L0  deterministic hard deny (catastrophic / credential / privilege-escalation / SSRF)      -> "deny"
//   L1  deterministic fast approve (generic SWE semantics, cross-platform)                     -> "auto_approve"
//   L2  optional LLM judge for the grey zone                                                    -> "auto_approve" | "deny" | L3
//   L3  user-selected fallback when L2 escalates / times out / errors                          -> "ask" | "deny"
//   native: grey zone with L2 disabled, or any internal error                                  -> "allow"
//           (except commands the managed output-filter allow rule could match                  -> "ask")

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildFilteredCommandLine, isWindowsArgSafe } from "./cli-filter.mjs";
import { makePathCtx } from "./approve/paths.mjs";
import { parseShell } from "./approve/shell-parse.mjs";
import { classifyToolCall, READ_TOOLS, META_SAFE_TOOLS } from "./approve/tools.mjs";

let _judgeModulePromise = null;
function loadJudgeModule() {
  if (!_judgeModulePromise) _judgeModulePromise = import("./agy-llm-judge.mjs").catch(() => null);
  return _judgeModulePromise;
}

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const DEFAULT_MODE = parseArg("--mode", process.env.AGY_FIXPACK_APPROVAL_MODE || "smart");
const DEFAULT_STATE_DIR = parseArg("--state-dir", process.env.AGY_FIXPACK_STATE_DIR || "");

const OWN_CLI_FILTER = (() => {
  const p = resolve(dirname(fileURLToPath(import.meta.url)), "cli-filter.mjs");
  try { return realpathSync(p); } catch { return p; }
})();

export function resolvePluginDir(stateDir) {
  if (!stateDir) return "";
  const clean = String(stateDir).replace(/[\\/]+$/, "");
  return /^(?:agy-fixpack|agy-fi~\d+)$/i.test(basename(clean)) ? clean : join(clean, "agy-fixpack");
}

function isOwnFilterScript(script, platform) {
  let real = script;
  try { real = realpathSync(script); } catch { return false; }
  return platform === "win32" ? real.toLowerCase() === OWN_CLI_FILTER.toLowerCase() : real === OWN_CLI_FILTER;
}

// ---- output-filter wrapper
//
// The managed settings.json rule `command(node <cli-filter.mjs>)` lets ANY command whose words start with
// `node <cli-filter.mjs>` run without a prompt, including one the model writes itself. So a command that could match
// that rule is either our exact canonical wrapper (then the inner command is what gets classified) or it is never
// handed back to agy with the neutral "allow".

const FILTER_NAME_RE = /cli-filter/i;
const NODE_WORD_RE = /^node(?:\.exe)?$/i;

function wordsOf(statements, out = []) {
  for (const st of statements) {
    out.push(st.words);
    for (const w of st.words) for (const sub of w.subs || []) {
      const p = parseShell(sub.src, sub.dialect);
      if (p.ok) wordsOf(p.statements, out);
    }
  }
  return out;
}

/**
 * How close `command` is to something agy's managed allow rule could match:
 *   "strong" - some statement runs `node <...cli-filter...>` (or the text cannot be parsed and names both);
 *   "weak"   - it names both node and cli-filter in some spelling, or uses ANSI-C `$'..\..'` escapes that can spell
 *              any word, so agy's own word splitting might still see the rule prefix;
 *   "none"   - neither.
 */
export function filterRuleExposure(command, platform = process.platform) {
  if (typeof command !== "string" || !command) return "none";
  const squashed = command.replace(/['"`\\^‘’‚‛“”„]/g, "");
  const named = FILTER_NAME_RE.test(squashed) && /node/i.test(squashed);
  const ansiC = platform !== "win32" && /\$'[^']*\\/.test(command);
  if (!named && !ansiC) return "none";
  const parsed = parseShell(command, platform === "win32" ? "pwsh" : "posix");
  if (!parsed.ok) return named ? "strong" : "weak";
  for (const words of wordsOf(parsed.statements)) {
    for (let i = 0; i + 1 < words.length; i += 1) {
      if (NODE_WORD_RE.test(words[i].text) && FILTER_NAME_RE.test(words[i + 1].text)) return "strong";
    }
  }
  return "weak";
}

/**
 * Strictly unwraps our own wrapper `node '<cli-filter.mjs>' --cap-bytes N --cmd '<command>'`: one statement, exactly
 * six literal words, no redirects / background / substitutions / expansions, our own script, and byte-identical to
 * what buildFilteredCommandLine() produces for the extracted command. Returns { kind: "wrapped", inner } on success,
 * { kind: "invalid", reason } for anything else that could match the managed allow rule, and { kind: "none" } otherwise.
 */
export function inspectOutputFilterWrapper(command, platform = process.platform) {
  const exposure = filterRuleExposure(command, platform);
  if (exposure !== "strong") return { kind: "none", exposure };
  const invalid = (reason) => ({ kind: "invalid", exposure, reason });
  const parsed = parseShell(command, platform === "win32" ? "pwsh" : "posix");
  if (!parsed.ok) return invalid(parsed.reason);
  if (parsed.statements.length !== 1) return invalid("more than one statement");
  const st = parsed.statements[0];
  if (st.redirects.length > 0 || st.background) return invalid("redirect or background operator");
  if (st.words.length !== 6) return invalid("unexpected argument count");
  if (st.words.some((w) => w.hasSub || (w.subs && w.subs.length > 0) || (w.expansions && w.expansions.length > 0) || w.scriptblock)) {
    return invalid("substitution or expansion in the wrapper");
  }
  const [node, script, capFlag, cap, cmdFlag, inner] = st.words.map((w) => w.text);
  if (node !== "node" || capFlag !== "--cap-bytes" || !/^\d+$/.test(cap) || cmdFlag !== "--cmd") return invalid("not the wrapper argument layout");
  if (!isOwnFilterScript(script, platform)) return invalid("not the managed cli-filter.mjs");
  if (platform === "win32" && !isWindowsArgSafe(inner)) return invalid("inner command is not a safe PowerShell argument");
  if (buildFilteredCommandLine(inner, script, cap, platform) !== command) return invalid("not the canonical wrapper text");
  return { kind: "wrapped", exposure, inner };
}

/** Returns the inner command of our own output-filter wrapper, or `command` unchanged. */
export function unwrapOutputFilter(command, platform = process.platform) {
  if (typeof command !== "string") return command;
  const r = inspectOutputFilterWrapper(command, platform);
  return r.kind === "wrapped" ? r.inner : command;
}

function commandArgKeys(args) {
  return ["CommandLine", "command"].filter((k) => args && typeof args[k] === "string");
}

/** Highest managed-allow-rule exposure over the command arguments of a payload (used on error paths too). */
function payloadExposure(payload, platform) {
  let best = "none";
  for (const k of commandArgKeys(payload?.toolCall?.args)) {
    const e = filterRuleExposure(payload.toolCall.args[k], platform);
    if (e === "strong") return e;
    if (e === "weak") best = e;
  }
  return best;
}

function tokenizePrefix(p) {
  return String(p).trim().split(/\s+/).filter(Boolean);
}

/** User-global prefix rules from `<state>/config.json` → autoApproveRules. Repository files are never consulted. */
export function loadUserRules(stateDir, caseInsensitive) {
  const out = { allow: [], exclude: [] };
  const dir = resolvePluginDir(stateDir);
  if (!dir) return out;
  try {
    const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    const r = cfg?.autoApproveRules;
    // The command head is compared without directory and .exe/.cmd/.bat/.com suffix, so the rule's first word is too.
    const norm = (toks) => toks.map((t, i) => (i === 0 ? t.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/i, "") : caseInsensitive ? t.toLowerCase() : t));
    if (Array.isArray(r?.allowCommandPrefixes)) out.allow = r.allowCommandPrefixes.filter((x) => typeof x === "string" && x.trim()).map((x) => norm(tokenizePrefix(x)));
    if (Array.isArray(r?.excludeCommandPrefixes)) out.exclude = r.excludeCommandPrefixes.filter((x) => typeof x === "string" && x.trim()).map((x) => norm(tokenizePrefix(x)));
  } catch {}
  return out;
}

function buildEnv(payload, opts = {}) {
  const platform = opts.platform || process.platform;
  const roots = [];
  if (Array.isArray(payload?.workspacePaths)) for (const w of payload.workspacePaths) if (typeof w === "string" && w) roots.push(w);
  const cwd = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : roots[0] || process.cwd();
  if (roots.length === 0) roots.push(cwd);
  const ctx = makePathCtx({ platform, home: opts.home || homedir(), cwd, workspaceRoots: roots, env: opts.env || process.env, conversationId: payload?.conversationId || "", artifactDir: typeof payload?.artifactDirectoryPath === "string" ? payload.artifactDirectoryPath : "" });
  const dialect = opts.dialect || (platform === "win32" ? "pwsh" : "posix");
  const rules = opts.rules || loadUserRules(opts.stateDir ?? DEFAULT_STATE_DIR, ctx.caseInsensitive);
  return { ctx, dialect, rules };
}

/**
 * Deterministic L0/L1 classification. Returns { verdict: "deny"|"approve"|"grey", reason, layer }.
 */
export function classifyPreToolUse(payload, opts = {}) {
  return classifyWithUnwrap(payload, opts).result;
}

/**
 * Classification plus the payload it was made on (our wrapper replaced by its inner command), so L2 reviews exactly
 * what L0/L1 reviewed. Result flags: `wrapped` (strictly unwrapped wrapper), `wrapperInvalid` (wrapper-shaped but not
 * our exact wrapper) and `filterRule` ("strong" / "weak": the command could match the managed cli-filter allow rule,
 * so it must never get the neutral "allow").
 */
function classifyWithUnwrap(payload, opts = {}) {
  const env = buildEnv(payload, opts);
  const tc = payload?.toolCall;
  const args = tc && tc.args && typeof tc.args === "object" ? tc.args : null;
  let wrapped = false;
  let invalid = null;
  let exposure = "none";
  let nextArgs = null;
  for (const k of commandArgKeys(args)) {
    const r = inspectOutputFilterWrapper(args[k], env.ctx.platform);
    if (r.exposure === "strong" || (r.exposure === "weak" && exposure === "none")) exposure = r.exposure;
    if (r.kind === "wrapped") {
      wrapped = true;
      nextArgs = { ...(nextArgs ?? args), [k]: r.inner };
    } else if (r.kind === "invalid") {
      invalid = invalid ?? r.reason;
    }
  }
  if (nextArgs) payload = { ...payload, toolCall: { ...tc, args: nextArgs } };
  let result = classifyToolCall(payload, env);
  if (invalid) {
    // Looks like the wrapper but is not our exact wrapper: whatever it hides runs without a prompt under the managed
    // rule, so it is never approved here (an L0 deny on its visible text still stands).
    if (result.verdict !== "deny") result = { verdict: "grey", reason: `output-filter wrapper shape that fails strict unwrapping (${invalid})`, layer: "L1" };
    result = { ...result, filterRule: "strong", wrapperInvalid: true };
  } else if (exposure !== "none") {
    result = { ...result, filterRule: exposure };
  }
  if (wrapped) result = { ...result, wrapped: true };
  return { result, payload };
}

function isInternalSummarizer(env) {
  return env.AGY_FIXPACK_INTERNAL_SUMMARIZER === "1" || env.AGY_NEXT_INTERNAL_SUMMARIZER === "1";
}

/**
 * Full decision pipeline. Returns { decision, reason, layer } where decision is the exact agy PreToolUse value.
 */
export async function decidePreToolUse(payload, opts = {}) {
  const mode = opts.mode || DEFAULT_MODE;
  const stateDir = opts.stateDir ?? DEFAULT_STATE_DIR;
  const env = opts.env || process.env;
  let c;
  let judgedPayload = payload;
  try {
    ({ result: c, payload: judgedPayload } = classifyWithUnwrap(payload, opts));
  } catch (err) {
    let exposure = "strong";
    try { exposure = payloadExposure(payload, opts.platform || process.platform); } catch {}
    if (exposure !== "none") return { decision: "ask", reason: `agy-fixpack gate error on a command the managed output-filter allow rule could match: ${err?.message || err}`, layer: "L3" };
    return { decision: "allow", reason: `agy-fixpack gate error, deferring to native policy: ${err?.message || err}`, layer: "native" };
  }
  if (c.verdict === "deny") return { decision: "deny", reason: c.reason, layer: "L0" };

  if (isInternalSummarizer(env)) {
    const name = String(payload?.toolCall?.name || "").toLowerCase();
    if (READ_TOOLS.has(name) || META_SAFE_TOOLS.has(name)) return { decision: "auto_approve", reason: "internal summarizer read-only tool", layer: "L1" };
    return { decision: "deny", reason: "internal summarizer may only use read-only tools", layer: "L0" };
  }

  // Wrapper-shaped but not our exact wrapper: never approved and never neutral (the managed rule would run it).
  if (c.wrapperInvalid) return { decision: "ask", reason: c.reason, layer: "L3" };
  if (mode === "blacklist-only") return { decision: "auto_approve", reason: `passed L0 (blacklist-only mode): ${c.reason}`, layer: "L1" };
  if (c.verdict === "approve") return { decision: "auto_approve", reason: `agy-fixpack L1: ${c.reason}`, layer: "L1" };

  // Grey zone. The neutral "allow" hands the call to agy's own policy, which includes the managed cli-filter allow
  // rule, so a command that could match that rule gets "ask" wherever it would otherwise get "allow".
  const neutral = (reason) => (c.filterRule
    ? { decision: "ask", reason: `${reason}; could match the managed output-filter allow rule`, layer: "L3" }
    : { decision: "allow", reason, layer: "native" });
  const judgeMod = await loadJudgeModule();
  if (!judgeMod) return neutral(`grey zone (${c.reason}); L2 unavailable, deferring to native policy`);
  let judgeConfig;
  try {
    judgeConfig = opts.judgeConfig ?? judgeMod.loadJudgeConfig(stateDir, env);
  } catch {
    return neutral(`grey zone (${c.reason}); deferring to native policy`);
  }
  if (!judgeConfig?.enabled) return neutral(`grey zone (${c.reason}); L2 off, deferring to native policy`);
  const fallback = judgeConfig.fallback === "deny" ? "deny" : "ask";
  let judged;
  try {
    // L2 reviews the same command L0/L1 reviewed (our wrapper replaced by its inner command).
    judged = await judgeMod.evaluateGreyZoneWithLlm(judgedPayload, judgeConfig, {
      stateDir,
      home: opts.home,
      env,
      fetchImpl: opts.fetchImpl,
      transcriptPath: opts.transcriptPath,
      platform: opts.platform,
      now: opts.now,
      l1Reason: c.reason,
    });
  } catch (err) {
    return { decision: fallback, reason: `L2 judge error (${err?.message || err}); L3 fallback -> ${fallback}`, layer: "L3" };
  }
  if (judged?.decision === "allow" || judged?.decision === "auto_approve") {
    // Record the user words the approval rests on, so the decision log is auditable.
    const said = typeof payload?.lastUserInput === "string" ? payload.lastUserInput.replace(/\s+/g, " ").trim().slice(0, 160) : "";
    return { decision: "auto_approve", reason: said ? `${judged.reason} (user said: "${said}")` : judged.reason, layer: "L2" };
  }
  if (judged?.decision === "deny" && judged.hardBlock === true) return { decision: "deny", reason: judged.reason, layer: "L2" };
  return { decision: fallback, reason: judged?.reason || `L2 escalated; L3 fallback -> ${fallback}`, layer: "L3" };
}

// ---- backwards-compatible names used by tests and other modules
export function evaluateToolUse(payload, mode = DEFAULT_MODE, opts = {}) {
  const c = classifyPreToolUse(payload, opts);
  if (c.verdict === "deny") return { decision: "deny", reason: c.reason, layer: "L0" };
  if (c.wrapperInvalid) return { decision: "ask", reason: c.reason, layer: "L3" };
  if (mode === "blacklist-only" || c.verdict === "approve") return { decision: "auto_approve", reason: c.reason, layer: "L1" };
  if (c.filterRule) return { decision: "ask", reason: c.reason, layer: "L3" };
  return { decision: "allow", reason: c.reason, layer: "native" };
}

export async function evaluateToolUseWithJudge(payload, mode = DEFAULT_MODE, opts = {}) {
  return decidePreToolUse(payload, { ...opts, mode });
}

// ---- decision log (B14)
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const SECRET_RE = /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|AKIA[0-9A-Z]{16})\b/g;
function redact(s, max = 200) {
  let t = String(s ?? "")
    .replace(SECRET_RE, "[REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]")
    .replace(/\b((?:api[_-]?key|token|secret|password|passwd)\s*[=:]\s*)\S{4,}/gi, "$1[REDACTED]")
    .replace(/[\r\n]+/g, " ");
  return t.length > max ? t.slice(0, max) + "…" : t;
}

export function logDecision(stateDir, payload, result, durationMs) {
  const dir = resolvePluginDir(stateDir);
  if (!dir) return;
  try {
    const debugDir = join(dir, "debug");
    mkdirSync(debugDir, { recursive: true });
    const file = join(debugDir, "events.jsonl");
    try { if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, file + ".1"); } catch {}
    const tc = payload?.toolCall || {};
    const args = tc.args || {};
    const target = args.CommandLine ?? args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.DirectoryPath ?? args.Url ?? "";
    const entry = {
      ts: new Date().toISOString(),
      category: "auto-approve",
      event: "decision",
      level: result.decision === "deny" ? "warn" : "info",
      sessionId: payload?.conversationId || undefined,
      summary: `layer=${result.layer} tool=${tc.name || "?"} decision=${result.decision}`,
      data: { layer: result.layer, tool: tc.name || null, decision: result.decision, reason: redact(result.reason, 300), target: redact(target, 200), durationMs },
    };
    appendFileSync(file, JSON.stringify(entry) + "\n");
  } catch {}
}

function readStdin(timeoutMs = 1500) {
  return new Promise((resolvePromise) => {
    let data = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { process.stdin.pause(); process.stdin.unref?.(); process.stdin.destroy?.(); } catch {}
      resolvePromise(data);
    };
    const timer = setTimeout(finish, timeoutMs);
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

function isMainModule() {
  if (!process.argv[1]) return false;
  const target = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === "win32" ? import.meta.url.toLowerCase() === target.toLowerCase() : import.meta.url === target;
}

let rawInput = "";

async function main() {
  const started = Date.now();
  const raw = await readStdin();
  rawInput = raw;
  let payload = null;
  try { payload = raw.trim() ? JSON.parse(raw) : null; } catch {}
  if (!payload || typeof payload !== "object") {
    process.stdout.write(JSON.stringify({ decision: "allow", reason: "agy-fixpack: unreadable hook input, deferring to native policy" }) + "\n");
    return;
  }
  const result = await decidePreToolUse(payload);
  process.stdout.write(JSON.stringify({ decision: result.decision, reason: result.reason }) + "\n");
  logDecision(DEFAULT_STATE_DIR, payload, result, Date.now() - started);
}

if (isMainModule()) {
  main().catch(() => {
    // Never neutral for anything that might run under the managed cli-filter allow rule.
    const risky = FILTER_NAME_RE.test(rawInput.replace(/['"`\\^]/g, ""));
    const decision = risky ? "ask" : "allow";
    process.stdout.write(JSON.stringify({ decision, reason: `agy-fixpack gate crashed, ${risky ? "asking" : "deferring to native policy"}` }) + "\n");
  });
}
