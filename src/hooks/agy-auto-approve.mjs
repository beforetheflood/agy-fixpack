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

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decodeBase64UrlCommand } from "./cli-filter.mjs";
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
  return basename(clean).toLowerCase() === "agy-fixpack" ? clean : join(clean, "agy-fixpack");
}

/** Unwrap the output-filter rewrite `node '<our cli-filter.mjs>' --cap-bytes N --b64 b:...` back to the real command. */
function isOwnFilterScript(script, platform) {
  let real = script;
  try { real = realpathSync(script); } catch { return false; }
  return platform === "win32" ? real.toLowerCase() === OWN_CLI_FILTER.toLowerCase() : real === OWN_CLI_FILTER;
}

export function unwrapOutputFilter(command, platform = process.platform) {
  if (typeof command !== "string") return command;
  // Plain POSIX form: node '<cli-filter.mjs>' --cap-bytes N --cmd '<command>'
  if (/cli-filter\.mjs/.test(command) && /--cmd(?:-env)?\s/.test(command)) {
    const parsed = parseShell(command, platform === "win32" ? "pwsh" : "posix");
    if (parsed.ok) {
      const sts = parsed.statements;
      const find = (s) => s.words.length >= 6 && /^node(?:\.exe)?$/i.test(s.words[0].text) && /cli-filter\.mjs$/i.test(s.words[1].text) && s.words[2].text === "--cap-bytes" && /^\d+$/.test(s.words[3].text);
      if (platform !== "win32" && sts.length === 1 && find(sts[0]) && sts[0].words[4].text === "--cmd" && sts[0].words.length === 6 && sts[0].redirects.length === 0) {
        if (isOwnFilterScript(sts[0].words[1].text, platform)) return sts[0].words[5].text;
        return command;
      }
      // Windows form: $env:AGY_FIXPACK_FILTER_CMD='<command>'; node "<cli-filter.mjs>" --cap-bytes N --cmd-env AGY_FIXPACK_FILTER_CMD; exit $LASTEXITCODE
      if (platform === "win32" && sts.length === 3 && find(sts[1]) && sts[1].words[4].text === "--cmd-env" && sts[1].words[5].text === "AGY_FIXPACK_FILTER_CMD") {
        const m = /^\$env:AGY_FIXPACK_FILTER_CMD=([\s\S]*)$/i.exec(sts[0].words.map((w) => w.text).join(" "));
        const exitOk = sts[2].words.map((w) => w.text).join(" ").toLowerCase() === "exit $lastexitcode";
        if (m && exitOk && sts[0].words.length === 1 && isOwnFilterScript(sts[1].words[1].text, platform)) return m[1];
        return command;
      }
    }
    return command;
  }
  const m = command.match(/^\s*(?:node|node\.exe|&\s*node(?:\.exe)?|&\s*"[^"]*node(?:\.exe)?")\s+("[^"\r\n]*cli-filter\.mjs"|'[^'\r\n]*cli-filter\.mjs'|\S*cli-filter\.mjs)\s+--cap-bytes\s+\d+\s+--b64\s+(b:[A-Za-z0-9_-]+)(?:\s*;\s*exit\s+\$LASTEXITCODE)?\s*$/i);
  if (!m) return command;
  const script = m[1].replace(/^(['"])(.*)\1$/, "$2");
  let real = script;
  try { real = realpathSync(script); } catch { return command; }
  const same = platform === "win32" ? real.toLowerCase() === OWN_CLI_FILTER.toLowerCase() : real === OWN_CLI_FILTER;
  if (!same) return command;
  try { return decodeBase64UrlCommand(m[2]); } catch { return command; }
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
    const norm = (toks) => toks.map((t, i) => (i === 0 || caseInsensitive ? t.toLowerCase() : t));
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
  const env = buildEnv(payload, opts);
  const tc = payload?.toolCall;
  let wrapped = false;
  if (tc && tc.args && typeof tc.args.CommandLine === "string") {
    const unwrapped = unwrapOutputFilter(tc.args.CommandLine, env.ctx.platform);
    if (unwrapped !== tc.args.CommandLine) {
      wrapped = true;
      payload = { ...payload, toolCall: { ...tc, args: { ...tc.args, CommandLine: unwrapped } } };
    }
  }
  const r = classifyToolCall(payload, env);
  return wrapped ? { ...r, wrapped: true } : r;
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
  try {
    c = classifyPreToolUse(payload, opts);
  } catch (err) {
    return { decision: "allow", reason: `agy-fixpack gate error, deferring to native policy: ${err?.message || err}`, layer: "native" };
  }
  if (c.verdict === "deny") return { decision: "deny", reason: c.reason, layer: "L0" };

  if (isInternalSummarizer(env)) {
    const name = String(payload?.toolCall?.name || "").toLowerCase();
    if (READ_TOOLS.has(name) || META_SAFE_TOOLS.has(name)) return { decision: "auto_approve", reason: "internal summarizer read-only tool", layer: "L1" };
    return { decision: "deny", reason: "internal summarizer may only use read-only tools", layer: "L0" };
  }

  if (mode === "blacklist-only") return { decision: "auto_approve", reason: `passed L0 (blacklist-only mode): ${c.reason}`, layer: "L1" };
  if (c.verdict === "approve") return { decision: "auto_approve", reason: `agy-fixpack L1: ${c.reason}`, layer: "L1" };

  // Grey zone
  const judgeMod = await loadJudgeModule();
  if (!judgeMod) return { decision: "allow", reason: `grey zone (${c.reason}); L2 unavailable, deferring to native policy`, layer: "native" };
  let judgeConfig;
  try {
    judgeConfig = opts.judgeConfig ?? judgeMod.loadJudgeConfig(stateDir, env);
  } catch {
    return { decision: "allow", reason: `grey zone (${c.reason}); deferring to native policy`, layer: "native" };
  }
  if (!judgeConfig?.enabled) {
    // A wrapped command matches the managed settings.json allow rule, so "allow" would skip native review: ask instead.
    if (c.wrapped) return { decision: "ask", reason: `grey zone inside output-filter wrapper (${c.reason})`, layer: "L3" };
    return { decision: "allow", reason: `grey zone (${c.reason}); L2 off, deferring to native policy`, layer: "native" };
  }
  const fallback = judgeConfig.fallback === "deny" ? "deny" : "ask";
  let judged;
  try {
    judged = await judgeMod.evaluateGreyZoneWithLlm(payload, judgeConfig, {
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
    // Record the user words the approval rests on, so the decision log is auditable (AA-05).
    const said = typeof payload?.lastUserInput === "string" ? payload.lastUserInput.replace(/\s+/g, " ").trim().slice(0, 160) : "";
    return { decision: "auto_approve", reason: said ? `${judged.reason} (user said: "${said}")` : judged.reason, layer: "L2" };
  }
  if (judged?.decision === "deny" && !/L3 fallback/i.test(judged.reason || "")) return { decision: "deny", reason: judged.reason, layer: "L2" };
  return { decision: fallback, reason: judged?.reason || `L2 escalated; L3 fallback -> ${fallback}`, layer: "L3" };
}

// ---- backwards-compatible names used by tests and other modules
export function evaluateToolUse(payload, mode = DEFAULT_MODE, opts = {}) {
  const c = classifyPreToolUse(payload, opts);
  if (c.verdict === "deny") return { decision: "deny", reason: c.reason, layer: "L0" };
  if (mode === "blacklist-only" || c.verdict === "approve") return { decision: "auto_approve", reason: c.reason, layer: "L1" };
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

async function main() {
  const started = Date.now();
  const raw = await readStdin();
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
    process.stdout.write(JSON.stringify({ decision: "allow", reason: "agy-fixpack gate crashed, deferring to native policy" }) + "\n");
  });
}
