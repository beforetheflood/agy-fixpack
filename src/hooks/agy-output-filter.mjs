#!/usr/bin/env node
// Zero-dependency PreToolUse (`overwrite` <= 7,900 B -> <= 8,800 B inline) + PostToolUse audit hook
// for agy-fixpack. Zero MCP tools, zero Turn-0 schema bloat, zero SQLite dependency.

import { classifyPreToolUse } from "./agy-auto-approve.mjs";
import { appendFileSync, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  compressCliOutput,
  encodeBase64UrlCommand,
  MAX_FILTERED_OUTPUT_BYTES,
  normalizeTerminalOutput,
} from "./cli-filter.mjs";

export { normalizeTerminalOutput };

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const MAX_BYTES =
  Number(
    parseArg(
      "--cap-bytes",
      process.env.AGY_FIXPACK_OUTPUT_CAP_BYTES || process.env.AGY_NEXT_OUTPUT_CAP_BYTES || String(MAX_FILTERED_OUTPUT_BYTES),
    ),
  ) || MAX_FILTERED_OUTPUT_BYTES;
const STATE_DIR = parseArg("--state-dir", process.env.AGY_FIXPACK_STATE_DIR || process.env.OVIS_STATE_DIR || "");
const PHASE = parseArg("--phase", "auto"); // "pre" | "post" | "auto"
const DEFAULT_DECISION = parseArg("--default-decision", "allow") === "ask" ? "ask" : "allow";
const MAX_AUDIT_LOG_BYTES = 2 * 1024 * 1024;

// Strictly finite, high-noise verification/build/search commands whose stdout/stderr regularly exceeds agy's ~10 KB disk-spill threshold.
// Intentionally excludes long-running servers/watchers (`dev`, `start`, `serve`, `up`, `runserver`, bare `node <file>`, `cargo run`, `logs -f`)
// and verbatim-output commands (`git diff`, `git show`) so streaming output and exact patches are never buffered or truncated.
const QUOTED_OR_WORD = String.raw`(?:"[^"]+"|'[^']+'|\S+)`;
const GIT_GLOBAL_FLAGS = `(?:(?:-[Cc]|--git-dir|--work-tree)\\s+${QUOTED_OR_WORD}\\s+|(?:--git-dir=|--work-tree=)${QUOTED_OR_WORD}\\s+|--(?:no-pager|paginate|bare|literal-pathspecs)\\s+)*`;
const PKG_GLOBAL_FLAGS = `(?:(?:--prefix|--dir|--cwd|-C)\\s+${QUOTED_OR_WORD}\\s+|(?:--prefix=|--dir=|--cwd=)${QUOTED_OR_WORD}\\s+)*`;

const WRAPPABLE_COMMAND_RE = new RegExp(
  `^\\s*(?:` +
    `(?:bun|npm|pnpm|yarn)\\s+${PKG_GLOBAL_FLAGS}(?:test|build|lint|typecheck|check|ci|install|i|add|update|audit|outdated|run\\s+(?:test(?:[:_-][^\\s]+)?|build(?:[:_-][^\\s]+)?|lint(?:[:_-][^\\s]+)?|typecheck(?:[:_-][^\\s]+)?|check(?:[:_-][^\\s]+)?|fmt|format|verify|ci))\\b` +
    `|npx\\s+(?:vitest|jest|mocha|tsc|eslint|oxlint|biome|prettier|playwright|turbo|nx|ruff|pytest)\\b` +
    `|(?:pytest|vitest|jest|mocha|tsc|eslint|oxlint|biome|prettier|ruff|mypy|flake8|pylint|webpack|esbuild|turbo|nx|rustc|cmake|ninja|ctest|mvn|gradle|\\.?[\\\\/]gradlew|xcodebuild|bazel)\\b` +
    `|(?:cargo)\\s+(?:--manifest-path\\s+${QUOTED_OR_WORD}\\s+|--manifest-path=${QUOTED_OR_WORD}\\s+)?(?:test|build|check|clippy|fmt|doc|bench|nextest)\\b` +
    `|(?:go)\\s+(?:test|build|vet|generate|mod)\\b` +
    `|(?:dotnet)\\s+(?:test|build|restore|format|pack|publish)\\b` +
    `|(?:python3?)\\s+-m\\s+(?:pytest|unittest|mypy|ruff|flake8|pylint|pip\\s+install)\\b` +
    `|(?:uv)\\s+(?:run\\s+(?:pytest|ruff|mypy|flake8|pylint)|pip|sync|lock)\\b` +
    `|(?:git)\\s+${GIT_GLOBAL_FLAGS}(?:log|status|blame|grep|shortlog)\\b` +
    `|(?:docker)\\s+(?:ps|images|build|inspect)\\b` +
    `|(?:kubectl)\\s+(?:get|describe)\\b` +
    `|(?:make)\\s+(?:test|build|check|lint|all|clean)\\b` +
    `|(?:rg|grep|fd|tree)\\b` +
  `)`,
  "i",
);

// Never rewrite interactive/streaming commands, shell chains/redirects/pipelines/subshells/heredocs/multiline, or already-wrapped commands
const UNWRAPPABLE_RE =
  /cli-filter\.mjs|[\r\n<>&|;`$()]|<<|(?:^|\s)(?:--watch|-w|--follow|-f|--interactive|-it|--serve|--open)(?=\s|$)|\b(?:vim|nano|less|more|top|htop|runserver|migrate\s+dev)\b/i;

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
    const timer = setTimeout(finish, 1500);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      const trimmed = data.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          JSON.parse(trimmed);
          finish();
        } catch {
          // wait for remaining bytes
        }
      }
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

export function trimToolOutputPayload(text, maxBytes = 8800) {
  return compressCliOutput(text, maxBytes);
}

export function shouldWrapCommand(command) {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 4000) return false;
  if (UNWRAPPABLE_RE.test(trimmed)) return false;
  return WRAPPABLE_COMMAND_RE.test(trimmed);
}

function quoteFilterPath(p) {
  return process.platform === "win32" ? `"${p.replace(/"/g, "")}"` : `'${p.replace(/'/g, "'\\''")}'`;
}

export function evaluatePreToolOutputFilter(payload, opts = {}) {
  const decision = opts.defaultDecision === "ask" ? "ask" : (opts.defaultDecision === "allow" ? "allow" : DEFAULT_DECISION);
  const toolCall = payload?.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : null;
  const toolName = String(toolCall?.name || payload?.toolName || payload?.name || "");
  const args = toolCall?.args || payload?.toolInput || payload?.args || {};

  if (toolName !== "run_command" && toolName !== "bash" && toolName !== "execute_command") {
    return { decision };
  }
  if (args?.IsDaemon === true || args?.is_daemon === true) {
    return { decision };
  }

  const cmdKey = typeof args.CommandLine === "string" ? "CommandLine" : typeof args.command === "string" ? "command" : null;
  if (!cmdKey) return { decision };
  const command = args[cmdKey];
  if (!shouldWrapCommand(command)) {
    return { decision };
  }
  // The rewritten command runs outside agy's terminal sandbox under a managed allow rule, so only commands the
  // PreToolUse gate classifies as L1-safe are ever wrapped; everything else keeps agy's native review path.
  if (opts.classify !== false) {
    try {
      const verdict = (opts.classifyImpl ?? classifyPreToolUse)(payload, opts.classifyOpts ?? {});
      if (verdict?.verdict !== "approve") return { decision };
    } catch {
      return { decision };
    }
  }

  const filterScript = opts.filterScriptPath ?? join(dirname(fileURLToPath(import.meta.url)), "cli-filter.mjs");
  const capBytes = opts.capBytes ?? MAX_BYTES;
  const encoded = encodeBase64UrlCommand(command);
  const baseRewritten = `node ${quoteFilterPath(filterScript)} --cap-bytes ${capBytes} --b64 ${encoded}`;
  // On Windows, agy's PowerShell host flattens non-zero native exit codes to 1 unless `exit $LASTEXITCODE` is explicit.
  const rewritten = process.platform === "win32" ? `${baseRewritten}; exit $LASTEXITCODE` : baseRewritten;

  return {
    decision,
    overwrite: { [cmdKey]: rewritten },
  };
}

export function appendAuditEntry(payload, stateDir = STATE_DIR) {
  if (!stateDir) return;
  if (!payload?.error && !payload?.toolCall?.name) return;
  try {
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
    const logDir = basename(clean).toLowerCase() === "agy-fixpack" ? clean : join(clean, "agy-fixpack");
    mkdirSync(logDir, { recursive: true });
    const auditFile = join(logDir, "tool-audit.jsonl");
    const rawError = typeof payload.error === "string" ? payload.error.trim().slice(0, 400) : null;
    const entryLine = JSON.stringify({
      ts: new Date().toISOString(),
      conversationId: payload.conversationId ?? payload.conversation_id ?? null,
      stepIdx: payload.stepIdx ?? null,
      tool: payload.toolCall?.name ?? payload.toolName ?? null,
      error: rawError || null,
    }) + "\n";
    if (existsSync(auditFile) && statSync(auditFile).size > MAX_AUDIT_LOG_BYTES) {
      writeFileSync(auditFile, entryLine, "utf8");
    } else {
      appendFileSync(auditFile, entryLine, "utf8");
    }
  } catch {
    // Non-fatal telemetry logging
  }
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
    process.stdout.write(PHASE === "pre" ? JSON.stringify({ decision: "allow" }) + "\n" : "{}\n");
    return;
  }

  const raw = await readStdinJson();
  let payload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    // ignore
  }

  const eventName = String(payload?.hookEventName || "");
  const isPre = PHASE === "pre" || (PHASE === "auto" && eventName === "PreToolUse");
  if (isPre) {
    const result = evaluatePreToolOutputFilter(payload);
    process.stdout.write(JSON.stringify(result) + "\n");
    return;
  }

  appendAuditEntry(payload);
  process.stdout.write("{}\n");
}

if (isMainModule()) {
  main().catch(() => {
    process.stdout.write(PHASE === "pre" ? JSON.stringify({ decision: DEFAULT_DECISION }) + "\n" : "{}\n");
  });
}
