#!/usr/bin/env node
// Zero-dependency PreToolUse (`overwrite` <= 7,900 B -> <= 8,800 B inline) + PostToolUse audit hook
// for agy-fixpack. Zero MCP tools, zero Turn-0 schema bloat, zero SQLite dependency.

import { classifyPreToolUse } from "./agy-auto-approve.mjs";
import { appendFileSync, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildFilteredCommandLine,
  compressCliOutput,
  isWindowsArgSafe,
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
const STATE_DIR = parseArg("--state-dir", process.env.AGY_FIXPACK_STATE_DIR || "");
const PHASE = parseArg("--phase", "auto"); // "pre" | "post" | "auto"
const DEFAULT_DECISION = parseArg("--default-decision", "allow") === "ask" ? "ask" : "allow";
// Opt-in: also wrap build/test/install commands (see BUILD_WRAPPABLE_COMMAND_RE); the installer adds the flag only
// when the user turned `outputFilter.wrapBuildCommands` on.
const WRAP_BUILD_COMMANDS = process.argv.includes("--wrap-build-commands");
const MAX_AUDIT_LOG_BYTES = 2 * 1024 * 1024;

// A wrapped command runs outside agy's terminal sandbox: the rewritten `node <cli-filter.mjs>` call is let through by
// a managed allow rule in settings.json. The agent can edit workspace files inside the sandbox, so a wrapped command
// that runs workspace code (or a workspace copy of a tool) would turn an ordinary edit into code running with the
// user's full permissions. The default set therefore only holds system tools that never execute workspace files or
// load code-bearing config from it. Every command is still classified L1 by the gate before it is wrapped.
// Excluded in both sets: long-running servers/watchers (`dev`, `start`, `serve`, `up`, `runserver`, bare
// `node <file>`, `cargo run`, `logs -f`) and verbatim-output commands (`git diff`, `git show`), so streaming output
// and exact patches are never buffered or truncated.
const QUOTED_OR_WORD = String.raw`(?:"[^"]+"|'[^']+'|\S+)`;
const PKG_GLOBAL_FLAGS = `(?:(?:--prefix|--dir|--cwd|-C)\\s+${QUOTED_OR_WORD}\\s+|(?:--prefix=|--dir=|--cwd=)${QUOTED_OR_WORD}\\s+)*`;

// Default set:
// - rg / grep / fd / tree: read files and print names or matches. The flags that start another program
//   (`rg --pre`, `fd --exec`) are refused by EXEC_FLAG_RE.
// - git log / blame / grep / shortlog: fsmonitor, gpg, pager and diff-driver programs come from the repository
//   config in `.git/`, which the gate never lets the agent write without a prompt. Global options that point git at
//   another config or git dir (`-c`, `-C`, `--git-dir`, `--work-tree`, `--bare`) are not matched, because the agent
//   could have planted a repository there, and `git grep -O` is refused.
// - docker ps / images / inspect, kubectl get / describe: query a daemon or API server, nothing is built. A
//   `--kubeconfig` from the workspace could name an exec credential plugin, so that flag is refused.
// `git status` is left out: its output is short, and agy's cloud safety monitor (sir_flash_lite) flags a command
// run through a node script outside the workspace, so wrapping it only raised alerts (field report, agy 1.5.23).
// Tool names must be followed by whitespace or the end, so `tree-sitter` or `grep-foo` never match.
const DEFAULT_WRAPPABLE_COMMAND_RE = new RegExp(
  `^\\s*(?:` +
    `(?:git)\\s+(?:--no-pager\\s+|--literal-pathspecs\\s+)*(?:log|blame|grep|shortlog)(?=\\s|$)` +
    `|(?:docker)\\s+(?:ps|images|inspect)(?=\\s|$)` +
    `|(?:kubectl)\\s+(?:get|describe)(?=\\s|$)` +
    `|(?:rg|grep|fd|tree)(?=\\s|$)` +
  `)`,
  "i",
);

// Opt-in set (config `outputFilter.wrapBuildCommands`, off by default). Every entry runs workspace code: package
// scripts and lifecycle hooks (bun/npm/pnpm/yarn, npx tools from node_modules), build.rs and proc macros (cargo,
// rustc), the go.mod toolchain line and `go generate`, Makefiles / CMakeLists / Gradle / Maven / Bazel / MSBuild
// files, conftest.py and plugin configs (pytest, mypy, pylint, flake8), JS config files (eslint, prettier, biome,
// oxlint, webpack, esbuild, vitest, jest, mocha, playwright, turbo, nx), `python -m` (puts the cwd first on
// sys.path), `uv run|sync|pip` (may build the project) and `docker build`. ruff and tsc load no code from their
// config, but they are usually installed inside the workspace (`.venv/bin`, `node_modules/.bin`), so the binary
// itself is a workspace file.
const BUILD_WRAPPABLE_COMMAND_RE = new RegExp(
  `^\\s*(?:` +
    `(?:bun|npm|pnpm|yarn)\\s+${PKG_GLOBAL_FLAGS}(?:test|build|lint|typecheck|check|ci|install|i|add|update|audit|outdated|run\\s+(?:test(?:[:_-][^\\s]+)?|build(?:[:_-][^\\s]+)?|lint(?:[:_-][^\\s]+)?|typecheck(?:[:_-][^\\s]+)?|check(?:[:_-][^\\s]+)?|fmt|format|verify|ci))\\b` +
    `|npx\\s+(?:vitest|jest|mocha|tsc|eslint|oxlint|biome|prettier|playwright|turbo|nx|ruff|pytest)\\b` +
    `|(?:pytest|vitest|jest|mocha|tsc|eslint|oxlint|biome|prettier|ruff|mypy|flake8|pylint|webpack|esbuild|turbo|nx|rustc|cmake|ninja|ctest|mvn|gradle|\\.?[\\\\/]gradlew|xcodebuild|bazel)\\b` +
    `|(?:cargo)\\s+(?:--manifest-path\\s+${QUOTED_OR_WORD}\\s+|--manifest-path=${QUOTED_OR_WORD}\\s+)?(?:test|build|check|clippy|fmt|doc|bench|nextest)\\b` +
    `|(?:go)\\s+(?:test|build|vet|generate|mod)\\b` +
    `|(?:dotnet)\\s+(?:test|build|restore|format|pack|publish)\\b` +
    `|(?:python3?)\\s+-m\\s+(?:pytest|unittest|mypy|ruff|flake8|pylint|pip\\s+install)\\b` +
    `|(?:uv)\\s+(?:run\\s+(?:pytest|ruff|mypy|flake8|pylint)|pip|sync|lock)\\b` +
    `|(?:docker)\\s+build\\b` +
    `|(?:make)\\s+(?:test|build|check|lint|all|clean)\\b` +
  `)`,
  "i",
);

// Flags of default-set tools that start another program (`rg --pre` / `--hostname-bin`, `fd -x` / `-X` / `--exec` /
// `--exec-batch`, `git grep -O` / `--open-files-in-pager`) or load an exec plugin (`kubectl --kubeconfig`). A
// command carrying one keeps its sandbox. Case-sensitive on purpose.
const EXEC_FLAG_RE = /(?:^|\s)(?:--pre(?:-glob)?|--hostname-bin|--exec(?:-batch)?|-[xX]|-O\S*|--open-files-in-pager\S*|--kubeconfig\S*)(?=[\s=]|$)/;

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

/**
 * True when `command` may be rewritten through cli-filter.mjs. `opts.wrapBuildCommands` adds the opt-in set of
 * build/test/install commands, which then run outside agy's terminal sandbox together with the workspace code they load.
 */
export function shouldWrapCommand(command, opts = {}) {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 4000) return false;
  if (UNWRAPPABLE_RE.test(trimmed) || EXEC_FLAG_RE.test(trimmed)) return false;
  if (DEFAULT_WRAPPABLE_COMMAND_RE.test(trimmed)) return true;
  return opts.wrapBuildCommands === true && BUILD_WRAPPABLE_COMMAND_RE.test(trimmed);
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
  const platform = opts.platform ?? process.platform;
  const wrapBuildCommands = typeof opts.wrapBuildCommands === "boolean" ? opts.wrapBuildCommands : WRAP_BUILD_COMMANDS;
  if (!shouldWrapCommand(command, { wrapBuildCommands })) {
    return { decision };
  }
  // On Windows the command travels as one PowerShell single-quoted native argument; skip what cannot survive that.
  if (platform === "win32" && !isWindowsArgSafe(command)) return { decision };
  // The rewritten command runs outside agy's terminal sandbox under a managed allow rule, so only commands the
  // PreToolUse gate classifies as L1-safe are ever wrapped; everything else keeps agy's native review path.
  if (opts.classify !== false) {
    try {
      const verdict = (opts.classifyImpl ?? classifyPreToolUse)(payload, opts.classifyOpts ?? { stateDir: STATE_DIR, platform });
      if (verdict?.verdict !== "approve") return { decision };
    } catch {
      return { decision };
    }
  }

  const filterScript = opts.filterScriptPath ?? join(dirname(fileURLToPath(import.meta.url)), "cli-filter.mjs");
  const capBytes = opts.capBytes ?? MAX_BYTES;
  // Plain-text wrapper: encoded payloads are flagged by agy's cloud safety monitor as obfuscation (real log finding).
  const rewritten = buildFilteredCommandLine(command, filterScript, capBytes, platform);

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
    const logDir = /^(?:agy-fixpack|agy-fi~\d+)$/i.test(basename(clean)) ? clean : join(clean, "agy-fixpack");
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


async function main() {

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
