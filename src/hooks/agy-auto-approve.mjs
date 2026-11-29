#!/usr/bin/env node
// Zero-dependency L0-L3 whitelist-escalation PreToolUse gate for agy-fixpack.
// Follows Antigravity official PreToolUse contract:
// - Stdin: { toolCall: { id, name, args }, stepIdx, cwd, workspacePaths, ... }
// - Stdout: { decision: "allow" | "deny" | "ask" | "force_ask", reason?: string }

import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decodeBase64UrlCommand } from "./cli-filter.mjs";

let _judgeModulePromise = null;
async function loadJudgeModule() {
  if (!_judgeModulePromise) {
    _judgeModulePromise = import("./agy-llm-judge.mjs").catch(() => null);
  }
  return _judgeModulePromise;
}

const MANAGED_CLI_FILTER_PATH = (() => {
  const candidate = resolve(dirname(fileURLToPath(import.meta.url)), "cli-filter.mjs");
  try {
    return realpathSync(candidate);
  } catch {
    return candidate;
  }
})();

function isVerifiedCliFilterScript(scriptArg, cwd = process.cwd()) {
  if (typeof scriptArg !== "string" || !scriptArg.trim()) return false;
  const unquoted = scriptArg.trim().replace(/^(['"])(.*)\1$/, "$2");
  if (!unquoted || basename(unquoted).toLowerCase() !== "cli-filter.mjs") return false;
  try {
    const resolved = isAbsolute(unquoted) ? resolve(unquoted) : resolve(cwd, unquoted);
    if (!existsSync(resolved)) return false;
    const realTarget = realpathSync(resolved);
    return process.platform === "win32"
      ? realTarget.toLowerCase() === MANAGED_CLI_FILTER_PATH.toLowerCase()
      : realTarget === MANAGED_CLI_FILTER_PATH;
  } catch {
    return false;
  }
}

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const DEFAULT_MODE = parseArg(
  "--mode",
  process.env.AGY_FIXPACK_APPROVAL_MODE || process.env.AGY_NEXT_APPROVAL_MODE || "smart",
);
const DEFAULT_STATE_DIR = parseArg(
  "--state-dir",
  process.env.AGY_FIXPACK_STATE_DIR || process.env.OVIS_STATE_DIR || "",
);

const SENSITIVE_PATH_PATTERNS = [
  /(?:^|[\\/])\.ssh(?:[\\/]|$)/i,
  /(?:^|[\\/])\.aws(?:[\\/]|$)/i,
  /(?:^|[\\/])\.gnupg(?:[\\/]|$)/i,
  /(?:^|[\\/])\.env(?:\.(?!example|sample|template)[a-z0-9_-]+)?$/i,
  /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/i,
  /(?:^|[\\/])credentials\.json$/i,
  /(?:^|[\\/])secrets?\.(?:json|ya?ml|toml)$/i,
];

const SENSITIVE_COMMAND_ARG_RE =
  /(?:^|[\s"'=\\/:])(?:\.ssh(?:[\\/]|$)|\.aws(?:[\\/]|$)|\.gnupg(?:[\\/]|$)|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|\.env(?:\.(?!example|sample|template)[a-z0-9_-]+)?(?=$|[\s"'./\\:?*]))/i;

const HARD_DENY_COMMAND_PATTERNS = [
  // rm with -r/-R/--recursive and -f/--force in any order against root/home/parent (including /* and quoted "$HOME")
  /\brm\b(?=[^\n]*(?:-[a-z]*[rR]|--recursive))(?=[^\n]*(?:-[a-z]*f|--force))[^\n]*\s+["']?(?:\/(?:\*|\s|$|["'])|~(?:[\\/]|$|\s|["'])|\$HOME(?:[\\/]|$|\s|["'])|\$\{HOME\}(?:[\\/]|$|\s|["'])|[a-z]:[\\/](?:\*|\s|$|["'])|\.\.(?:[\\/]|$|\s|["']))/i,
  // PowerShell Remove-Item and aliases (ri/rm/del/erase/rd/rmdir) with -r/-Recurse and -fo/-Force against drive root/home/parent (NOT .\dist)
  /\b(?:Remove-Item|ri|rm|del|erase|rd|rmdir)\b(?=[^\n]*-(?:r|rec|recurse)\b)(?=[^\n]*-(?:fo|force)\b)[^\n]*\s+["']?(?:[a-z]:[\\/](?:\*|\s|$|["'])|[\\/](?:\*|\s|$|["'])|~(?:[\\/]|$|\s|["'])|\$HOME(?:[\\/]|$|\s|["'])|\$env:USERPROFILE(?:[\\/]|$|\s|["'])|\.\.(?:[\\/]|$|\s|["']))/i,
  // Windows cmd recursive deletion: `rd /s ...` / `rmdir /s ...` targeting drive root/home/parent, and `del /s` / `erase /s`
  /\b(?:rd|rmdir)\b(?=[^\n]*\/s\b)[^\n]*\s+["']?(?:[a-z]:[\\/](?:\*|\s|$|["'])|[\\/](?:\*|\s|$|["'])|~(?:[\\/]|$|\s|["'])|%USERPROFILE%(?:[\\/]|$|\s|["'])|%HOMEDRIVE%(?:[\\/]|$|\s|["'])|\.\.(?:[\\/]|$|\s|["']))/i,
  /\b(?:del|erase)\b[^\n]*\/s(?=$|\s)/i,
  // Disk formatting (`format C:` — note no trailing \b after colon!)
  /\bformat\s+[a-z]:(?=$|[\s"'/\\])/i,
  // PowerShell privilege / execution-policy bypass / encoded command / registry / scheduled task tampering
  /\b(?:pwsh|powershell(?:\.exe)?)\b[^\n]*-(?:ExecutionPolicy|ep)\s+(?:Bypass|Unrestricted)\b/i,
  /\b(?:pwsh|powershell(?:\.exe)?)\b[^\n]*-(?:EncodedCommand|enc)\b/i,
  /\bSet-ExecutionPolicy\b[^\n]*(?:Bypass|Unrestricted)\b/i,
  /\bStart-Process\b[^\n]*-Verb\s+RunAs\b/i,
  /\b(?:Invoke-Expression|iex)\b/i,
  /\b(?:reg\s+delete|schtasks\s+\/create)\b/i,
  // Dangerous environment injection (LD_PRELOAD, NODE_OPTIONS, GIT_SSH_COMMAND, $env:NODE_OPTIONS=, etc.)
  /(?:^|[\s;&|:]|\$env:)(?:LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|DYLD_FRAMEWORK_PATH|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|PERL5OPT|GIT_SSH_COMMAND|GIT_EXEC_PATH|BASH_ENV|ENV|PROMPT_COMMAND|ZDOTDIR)\s*=/i,
  // Hidden dotfile wildcard reads (`cat .e*`, `Get-Content .e*`, `cat .*`) that bypass literal .env checks
  /\b(?:cat|head|tail|more|less|type|Get-Content|gc)\b[^\n]*(?:^|[\s"'=\\/])\.(?:e|s|a|g|n|c|\*|\?|\[)[^\s"']*[*?[\]]/i,
  // git hook/command hijacking (`git config core.hooksPath`, `git -c core.hooksPath=...`, `core.fsmonitor`, `core.sshCommand`)
  /\bgit\b[^\n]*(?:\bconfig\b|\s-c\s+)[^\n]*\bcore\.(?:hooksPath|fsmonitor|sshCommand)\b/i,
  // git push --force / -f / +refspec even with global flags like `git -C . --no-pager push -f`
  /\bgit\b[^\n]*\bpush\b[^\n]*(?:--force(?:-with-lease)?|\s-f\b|\s\+[^\s]+)/i,
  /\bgit\b[^\n]*\breset\s+--hard\b/i,
  /\b(?:DROP\s+DATABASE|DROP\s+SCHEMA|TRUNCATE\s+TABLE)\b/i,
  /\b(?:mkfs|dd\s+if=|diskpart|bcdedit|shutdown|reboot)\b/i,
  /\bcurl\b[^\n]*\|\s*(?:sh|bash|pwsh|powershell|iex)\b/i,
  /\birm\b[^\n]*\|\s*iex\b/i,
];

const SELF_PROTECTED_COMMAND_RE =
  /(?:^|[\s"'=\\/:])(?:\.gemini[\\/]config[\\/]hooks\.json|(?:\.agents|\.agent|_agents|_agent)[\\/]hooks\.json|\.git[\\/](?:config|hooks(?:[\\/]|$)))/i;

const SSRF_BLOCKED_URL_RE =
  /https?:\/\/(?:[^/\s]*@)?(?:\[?fd00:ec2::254\]?|169\.254\.169\.254|169\.254\.170\.2|100\.100\.100\.200|metadata\.google\.internal|metadata\.goog)(?:[:/]|$)/i;

const SELF_PROTECTED_PATTERNS = [
  /(?:^|[\\/])\.gemini[\\/]config[\\/]hooks\.json$/i,
  /(?:^|[\\/])(?:\.agents|\.agent|_agents|_agent)[\\/]hooks\.json$/i,
  /(?:^|[\\/])\.git[\\/](?:config|hooks(?:[\\/]|$))/i,
];

const SENSITIVE_WORKFLOW_WRITE_PATTERNS = [
  /(?:^|[\\/])\.github[\\/]workflows(?:[\\/]|$)/i,
  /(?:^|[\\/])\.husky(?:[\\/]|$)/i,
  /(?:^|[\\/])src[\\/]hooks(?:[\\/]|$)/i,
  /(?:^|[\\/])plugins[\\/](?:agy-fixpack|agy-next)[\\/]hooks(?:[\\/]|$)/i,
  /(?:^|[\\/])package\.json$/i,
];

const READ_ONLY_TOOLS = new Set([
  "read_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "glob",
  "search",
]);

// Built-in Antigravity UI / metadata / public-search tools with zero local filesystem or shell side effects.
const META_SAFE_TOOLS = new Set([
  "update_focus",
  "update_steps",
  "search_web",
  "search_marketplace",
  "list_plugin_accounts",
  "read_board",
  "swarm_wait",
  "ask_question",
  "read_terminal",
  "command_status",
  "list_resources",
  "read_resource",
]);

const WRITE_TOOLS = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

// Strictly read-only / non-destructive commands (no arbitrary code execution primitives) for L1 safe whitelist allow
const SAFE_READ_COMMANDS = new Set([
  "ls",
  "dir",
  "pwd",
  "echo",
  "cat",
  "head",
  "tail",
  "wc",
  "which",
  "where",
  "rg",
  "ripgrep",
  "grep",
  "egrep",
  "fgrep",
  "sort",
  "uniq",
  "cut",
  "tr",
  "jq",
  "stat",
  "file",
  "uname",
  "hostname",
  "whoami",
  "id",
  "date",
  "ps",
  "df",
  "du",
  "ss",
  "netstat",
  "tsc",
  "vitest",
  "jest",
  "Get-ChildItem",
  "Get-Content",
  "Select-String",
  "Select-Object",
  "Where-Object",
  "Sort-Object",
  "Measure-Object",
  "Format-Table",
  "Format-List",
  "Test-Path",
  "Get-Process",
  "Get-Command",
  "Get-Date",
  "Write-Host",
]);

const SAFE_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "branch", "rev-parse", "ls-files", "describe", "tag"]);
const SAFE_PKG_SUBCOMMANDS = new Set(["test", "typecheck", "lint", "build", "check"]);
const SAFE_PKG_RUN_SCRIPTS = new Set(["test", "test:unit", "typecheck", "lint", "build", "check", "fmt", "format"]);
const COMMAND_WRAPPERS = new Set(["env", "timeout", "nohup", "command", "nice"]);
const GIT_FLAGS_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]);

const SAFE_GIT_BRANCH_READ_FLAGS = new Set([
  "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "-l", "--list",
  "--show-current", "--no-color", "--color", "--merged", "--no-merged", "--contains",
]);

const SAFE_GIT_TAG_READ_FLAGS = new Set([
  "-l", "--list", "-n", "--no-color", "--color", "--merged", "--no-merged", "--contains", "--points-at",
]);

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

function stripWindowsTrailingDotsSpaces(rawPath) {
  const str = String(rawPath);
  const lastSep = Math.max(str.lastIndexOf("/"), str.lastIndexOf("\\"));
  const prefix = lastSep >= 0 ? str.slice(0, lastSep + 1) : "";
  const seg = str.slice(lastSep + 1);
  if (seg === "." || seg === "..") return str;
  const trimmed = seg.replace(/[.\s]+$/g, "");
  if (!trimmed || trimmed === "." || trimmed === "..") return str;
  return prefix + trimmed;
}

function expandLeadingHome(rawPath, home = homedir()) {
  const s = String(rawPath);
  if (s === "~") return home;
  if (s.startsWith("~/") || s.startsWith("~\\")) return join(home, s.slice(2));
  return s;
}

function realpathNative(p) {
  return typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p);
}

/**
 * Walks up ancestor directories until an existing path (or dangling symlink) is found,
 * resolves its realpath (defeating new-file creation through a workspace symlink pointing
 * to `~/.ssh` or outside), and re-appends non-existent tail segments.
 */
function normalizeCandidatePath(rawPath, cwd, depth = 0, home = homedir()) {
  const cleaned = stripWindowsTrailingDotsSpaces(expandLeadingHome(rawPath, home));
  const abs = resolve(cwd, cleaned);
  if (existsSync(abs)) {
    try { return realpathNative(abs); } catch {}
    return abs;
  }
  const missingTail = [];
  let cursor = abs;
  while (true) {
    if (depth < 8) {
      try {
        const st = lstatSync(cursor);
        if (st.isSymbolicLink()) {
          const linkTarget = resolve(dirname(cursor), readlinkSync(cursor));
          const resolvedTarget = normalizeCandidatePath(linkTarget, dirname(cursor), depth + 1, home);
          return missingTail.length > 0 ? join(resolvedTarget, ...missingTail) : resolvedTarget;
        }
      } catch {
        // Not a symlink / does not exist
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingTail.unshift(basename(cursor));
    cursor = parent;
    if (existsSync(cursor)) {
      try {
        return join(realpathNative(cursor), ...missingTail);
      } catch {
        break;
      }
    }
  }
  return abs;
}

function isSelfProtectedWritePath(rawPath, cwd) {
  const variants = [String(rawPath), normalizeCandidatePath(rawPath, cwd)];
  return variants.some((v) => SELF_PROTECTED_PATTERNS.some((p) => p.test(v)));
}

function isSensitiveWorkflowPath(rawPath, cwd) {
  const variants = [String(rawPath), normalizeCandidatePath(rawPath, cwd)];
  return variants.some((v) => SENSITIVE_WORKFLOW_WRITE_PATTERNS.some((p) => p.test(v)));
}

function isSensitivePath(rawPath, cwd) {
  const variants = [String(rawPath), stripWindowsTrailingDotsSpaces(rawPath), normalizeCandidatePath(rawPath, cwd)];
  for (const candidate of variants) {
    for (const pat of SENSITIVE_PATH_PATTERNS) {
      if (pat.test(candidate)) return true;
    }
  }
  return false;
}

function isInsideAnyWorkspace(targetPath, workspaceRoots) {
  if (!targetPath || workspaceRoots.length === 0) return false;
  for (const root of workspaceRoots) {
    try {
      const realRoot = existsSync(root) ? realpathNative(resolve(root)) : resolve(root);
      const absTarget = normalizeCandidatePath(targetPath, realRoot);
      const rel = process.platform === "win32"
        ? relative(realRoot.toLowerCase(), absTarget.toLowerCase())
        : relative(realRoot, absTarget);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

/** Quote-aware splitter for shell command chains (`&&`, `||`, `;`, `|`). */
function splitShellSegments(command) {
  const segments = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += ch + command[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    // Reject single `&` (Windows cmd.exe chaining / backgrounding) outside `&&`
    if (ch === "&" && command[i + 1] !== "&") {
      return null;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote) return null; // Unbalanced quotes -> ask
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeSegment(seg) {
  const tokens = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function parseGitSubcommand(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === "-c" || tok.startsWith("-c")) return null; // `-c core.sshCommand=...` is arbitrary code exec -> ask
    if (GIT_FLAGS_WITH_ARG.has(tok)) {
      i += 1; // skip value
      continue;
    }
    if (tok.startsWith("-")) continue;
    return tok.toLowerCase();
  }
  return null;
}

function tryUnwrapCliFilterCommand(tokens, cwd = process.cwd()) {
  if (tokens.length < 4) return null;
  const exe = basename(tokens[0] || "").toLowerCase();
  if (exe !== "node" && exe !== "node.exe") return null;
  if (!isVerifiedCliFilterScript(tokens[1] || "", cwd)) return null;
  let b64 = null;
  for (let i = 2; i < tokens.length; i += 1) {
    if (tokens[i] === "--b64" && i + 1 < tokens.length) {
      b64 = tokens[i + 1];
      i += 1;
    } else if (tokens[i] === "--cap-bytes" && i + 1 < tokens.length && /^\d+$/.test(tokens[i + 1])) {
      i += 1;
    } else {
      return null;
    }
  }
  if (!b64 || !b64.startsWith("b:")) return null;
  try {
    return decodeBase64UrlCommand(b64);
  } catch {
    return null;
  }
}

const PATH_BOUNDED_READ_COMMANDS = new Set([
  "cat",
  "head",
  "tail",
  "wc",
  "ls",
  "dir",
  "stat",
  "file",
  "du",
  "get-childitem",
  "get-content",
  "test-path",
  "type",
]);

const SEARCH_READ_COMMANDS = new Set(["rg", "ripgrep", "grep", "egrep", "fgrep", "select-string"]);
const NUMERIC_FLAG_TAKES_VALUE = new Set(["-n", "-c", "--lines", "--bytes", "-totalcount", "-tail", "-first", "-last", "-head", "-readcount"]);

const CONTENT_READ_COMMANDS = new Set(["cat", "head", "tail", "wc", "get-content", "type"]);
const GLOB_CHAR_RE = /[*?[\]]/;
const DOTFILE_GLOB_RE = /(?:^|[\\/])\.(?:e|s|a|g|n|c|\*|\?|\[)/i;

function checkContentReadGlob(lowerHead, rawTok) {
  if (!CONTENT_READ_COMMANDS.has(lowerHead)) return null;
  if (!GLOB_CHAR_RE.test(rawTok)) return null;
  if (DOTFILE_GLOB_RE.test(rawTok)) {
    return {
      decision: "deny",
      reason: `Blocked wildcard read matching hidden/sensitive dotfiles (${rawTok}) by agy-fixpack L0 policy.`,
    };
  }
  return {
    decision: "ask",
    reason: `Wildcard/glob file read (${rawTok}) requires review.`,
  };
}

function checkReadCommandPathArgs(head, tokens, workspaceRoots, primaryCwd, home) {
  const lowerHead = head.toLowerCase();
  const isBounded = PATH_BOUNDED_READ_COMMANDS.has(lowerHead);
  const isSearch = SEARCH_READ_COMMANDS.has(lowerHead);
  if (!isBounded && !isSearch) return null;

  let seenDoubleDash = false;
  let searchPatternSeen = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (!seenDoubleDash && tok === "--") {
      seenDoubleDash = true;
      continue;
    }
    if (!seenDoubleDash && tok.startsWith("-")) {
      const lowerFlag = tok.toLowerCase();
      if (lowerFlag === "-path" || lowerFlag === "-literalpath") {
        const val = tokens[i + 1];
        if (val) {
          i += 1;
          const globCheck = checkContentReadGlob(lowerHead, val);
          if (globCheck) return globCheck;
          const expanded = expandLeadingHome(val, home);
          if (isSensitivePath(expanded, primaryCwd)) {
            return { decision: "deny", reason: `Blocked access to sensitive path (${val}) by agy-fixpack L0 policy.` };
          }
          if (!isInsideAnyWorkspace(expanded, workspaceRoots)) {
            return { decision: "ask", reason: `Command '${head}' reads outside workspace (${val}) and requires review.` };
          }
        }
        continue;
      }
      if (NUMERIC_FLAG_TAKES_VALUE.has(lowerFlag)) {
        const nextVal = tokens[i + 1];
        if (nextVal && /^\+?\d+$/.test(nextVal)) {
          i += 1;
        }
        continue;
      }
      // Flags with inline `=` value like `--path=...`
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 0) {
        const flagName = tok.slice(0, eqIdx).toLowerCase();
        const flagVal = tok.slice(eqIdx + 1);
        if (flagName === "--path" || flagName === "-path" || flagName === "--file" || flagName === "-f") {
          const globCheck = checkContentReadGlob(lowerHead, flagVal);
          if (globCheck) return globCheck;
          const expanded = expandLeadingHome(flagVal, home);
          if (isSensitivePath(expanded, primaryCwd)) {
            return { decision: "deny", reason: `Blocked access to sensitive path (${flagVal}) by agy-fixpack L0 policy.` };
          }
          if (!isInsideAnyWorkspace(expanded, workspaceRoots)) {
            return { decision: "ask", reason: `Command '${head}' reads outside workspace (${flagVal}) and requires review.` };
          }
        }
      }
      continue;
    }

    // For rg/Select-String, the first positional argument is the search pattern; subsequent positionals are paths.
    if (isSearch && !searchPatternSeen) {
      searchPatternSeen = true;
      continue;
    }

    const globCheck = checkContentReadGlob(lowerHead, tok);
    if (globCheck) return globCheck;

    const expanded = expandLeadingHome(tok, home);
    if (isSensitivePath(expanded, primaryCwd)) {
      return { decision: "deny", reason: `Blocked access to sensitive path (${tok}) by agy-fixpack L0 policy.` };
    }
    if (!isInsideAnyWorkspace(expanded, workspaceRoots)) {
      return { decision: "ask", reason: `Command '${head}' reads outside workspace (${tok}) and requires review.` };
    }
  }
  return null;
}

function checkCommandSafety(command, depth = 0, workspaceRoots = [process.cwd()], home = homedir()) {
  const roots = Array.isArray(workspaceRoots) && workspaceRoots.length > 0 ? workspaceRoots : [process.cwd()];
  const primaryCwd = roots[0];

  // L0: Narrow catastrophic hard-deny (runs on full raw command before anything else)
  for (const pattern of HARD_DENY_COMMAND_PATTERNS) {
    if (pattern.test(command)) {
      return { decision: "deny", reason: "Blocked by agy-fixpack L0 safety policy." };
    }
  }
  if (SSRF_BLOCKED_URL_RE.test(command)) {
    return { decision: "deny", reason: "Blocked SSRF metadata/credential URL by agy-fixpack L0 policy." };
  }
  if (SENSITIVE_COMMAND_ARG_RE.test(command)) {
    return { decision: "deny", reason: "Blocked by agy-fixpack L0 sensitive-file command policy." };
  }
  if (SELF_PROTECTED_COMMAND_RE.test(command)) {
    return { decision: "deny", reason: "Blocked command touching agy-fixpack / git L0 self-protected path." };
  }

  // Unwrap our exact verified cli-filter.mjs wrapper (including Windows `; exit $LASTEXITCODE`) before `$` shell-expansion rejection
  if (depth === 0) {
    const wrappedMatch = command.match(
      /^\s*(?:node|node\.exe)\s+("[^"\r\n]*cli-filter\.mjs"|'[^'\r\n]*cli-filter\.mjs'|\S*cli-filter\.mjs)\s+--cap-bytes\s+\d+\s+--b64\s+(b:[A-Za-z0-9_-]+)(?:\s*;\s*exit\s+\$LASTEXITCODE)?\s*$/i,
    );
    if (wrappedMatch && isVerifiedCliFilterScript(wrappedMatch[1], primaryCwd)) {
      const decoded = decodeBase64UrlCommand(wrappedMatch[2]);
      if (decoded !== null) {
        return checkCommandSafety(decoded, depth + 1, roots, home);
      }
    }
  }

  // Strip benign stderr-only / null redirects (`2>&1`, `2>/dev/null`, `2>$null`) for L1 syntax check only
  const l1SanitizedCommand = command.replace(/(?:^|\s)2>(?:&1|\/dev\/null|\$null)(?=\s|$|[;&|])/gi, " ");

  // Reject newlines, subshells, env expansion, or redirections in L1 fast allow
  if (/[\r\n`$<>()]|%[^%\s]+%/.test(l1SanitizedCommand)) {
    return { decision: "ask", reason: "Multiline command, shell expansion, subshell, or redirection requires review." };
  }

  const segments = splitShellSegments(l1SanitizedCommand);
  if (!segments || segments.length === 0) {
    return { decision: "ask", reason: "Complex or unbalanced shell syntax requires review." };
  }

  for (const seg of segments) {
    let tokens = tokenizeSegment(seg);
    // Unwrap benign wrappers (`env`, `timeout 10`, `nohup`) before checking command head
    while (tokens.length > 0) {
      const h = tokens[0] || "";
      if (h.includes("=") && /^[A-Za-z_][A-Za-z0-9_]*=/.test(h)) {
        tokens = tokens.slice(1);
        continue;
      }
      if (COMMAND_WRAPPERS.has(h)) {
        tokens = tokens.slice(1);
        while (tokens.length > 0 && (tokens[0].startsWith("-") || (h === "timeout" && /^\d+[smhd]?$/.test(tokens[0])))) {
          tokens = tokens.slice(1);
        }
        continue;
      }
      break;
    }

    // If wrapped by verified `cli-filter.mjs --b64 b:...`, inspect the true inner command
    if (depth < 2) {
      const unwrapped = tryUnwrapCliFilterCommand(tokens, primaryCwd);
      if (unwrapped !== null) {
        const innerRes = checkCommandSafety(unwrapped, depth + 1, roots, home);
        if (innerRes.decision !== "allow") return innerRes;
        continue;
      }
    }

    const head = tokens[0] || "";
    if (!head) return { decision: "ask", reason: "Empty command segment." };

    if (head === "rg" || head === "ripgrep") {
      if (tokens.some((t) => t === "--pre" || t.startsWith("--pre="))) {
        return { decision: "ask", reason: "rg --pre executes external preprocessor commands." };
      }
      continue;
    }

    if (head === "git") {
      const sub = parseGitSubcommand(tokens);
      if (!sub || !SAFE_GIT_SUBCOMMANDS.has(sub)) {
        return { decision: "ask", reason: `git ${sub ?? "(option)"} requires review.` };
      }
      if (tokens.some((t) => t === "--output" || t.startsWith("--output=") || t === "--ext-diff")) {
        return { decision: "ask", reason: `git ${sub} with output/ext-diff option requires review.` };
      }
      if (sub === "branch") {
        const subIdx = tokens.findIndex((t) => t.toLowerCase() === "branch");
        const rest = subIdx >= 0 ? tokens.slice(subIdx + 1) : [];
        const allSafe = rest.every(
          (t) => SAFE_GIT_BRANCH_READ_FLAGS.has(t) || /^--(?:sort|format|color)=/.test(t),
        );
        if (!allSafe) {
          return { decision: "ask", reason: "Mutating or non-listing git branch requires review." };
        }
      }
      if (sub === "tag") {
        const subIdx = tokens.findIndex((t) => t.toLowerCase() === "tag");
        const rest = subIdx >= 0 ? tokens.slice(subIdx + 1) : [];
        const hasListFlag = rest.some((t) => t === "-l" || t === "--list");
        const hasMutatingFlag = rest.some(
          (t) => /^-(?:[asudfm]|-annotate|-sign|-delete|-force|-message|-local-user|-edit|-cleanup)/.test(t),
        );
        const allSafe =
          !hasMutatingFlag &&
          (rest.length === 0 ||
            hasListFlag ||
            rest.every((t) => SAFE_GIT_TAG_READ_FLAGS.has(t) || /^--(?:sort|format|color|points-at|contains|merged|no-merged)=/.test(t)));
        if (!allSafe) {
          return { decision: "ask", reason: "Mutating git tag requires review." };
        }
      }
      continue;
    }

    if (head === "bun" || head === "npm" || head === "pnpm" || head === "yarn") {
      const sub = (tokens[1] || "").toLowerCase();
      if (
        tokens.some(
          (t) =>
            t === "-e" ||
            t === "--eval" ||
            t === "-r" ||
            t === "--require" ||
            t === "--preload" ||
            t.startsWith("--preload=") ||
            t.startsWith("--require="),
        )
      ) {
        return { decision: "ask", reason: `${head} inline eval/preload requires review.` };
      }
      if (sub === "run") {
        const scriptName = (tokens[2] || "").toLowerCase();
        if (!SAFE_PKG_RUN_SCRIPTS.has(scriptName)) {
          return { decision: "ask", reason: `${head} run ${scriptName || "(missing)"} requires review.` };
        }
        continue;
      }
      if (!SAFE_PKG_SUBCOMMANDS.has(sub)) {
        return { decision: "ask", reason: `${head} ${sub || "(flag)"} requires review.` };
      }
      continue;
    }

    if (head === "cargo" || head === "go" || head === "pytest") {
      const sub = (tokens[1] || "").toLowerCase();
      if (head !== "pytest" && !["test", "check", "build", "fmt", "vet", "clippy"].includes(sub)) {
        return { decision: "ask", reason: `${head} ${sub} requires review.` };
      }
      continue;
    }

    if (!SAFE_READ_COMMANDS.has(head)) {
      return { decision: "ask", reason: `Command '${head}' is outside L1 safe whitelist.` };
    }
    const readPathCheck = checkReadCommandPathArgs(head, tokens, roots, primaryCwd, home);
    if (readPathCheck) {
      return readPathCheck;
    }
  }

  return { decision: "allow", reason: "Allowed by agy-fixpack L1 safe workspace command whitelist." };
}

function collectPathCandidates(input) {
  const keys = [
    "Path", "path", "AbsolutePath", "TargetFile", "file_path",
    "SearchPath", "DirectoryPath", "SearchDirectory", "FilePath", "TargetPath",
  ];
  const out = [];
  for (const k of keys) {
    const val = input?.[k];
    if (typeof val === "string" && val.length > 0) out.push(val);
  }
  for (const arrKey of ["Paths", "paths", "Files", "files"]) {
    const arr = input?.[arrKey];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === "string" && item.length > 0) out.push(item);
      }
    }
  }
  return out;
}

function canonicalDir(dirPath) {
  const abs = resolve(dirPath);
  if (existsSync(abs)) {
    try { return realpathNative(abs); } catch {}
  }
  const parent = dirname(abs);
  if (parent !== abs && existsSync(parent)) {
    try { return join(realpathNative(parent), basename(abs)); } catch {}
  }
  return abs;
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
  return basename(clean).toLowerCase() === "agy-fixpack" ? clean : join(clean, "agy-fixpack");
}

function isManagedHandoffFile(targetPath, cwd, stateDir) {
  if (!targetPath || !stateDir) return false;
  try {
    const absTarget = normalizeCandidatePath(targetPath, cwd);
    const candidateDirs = [
      canonicalDir(join(resolvePluginDir(stateDir), "handoffs")),
      canonicalDir(join(stateDir, "agy-next", "handoffs")),
    ];
    for (const handoffsDir of candidateDirs) {
      const rel = process.platform === "win32"
        ? relative(handoffsDir.toLowerCase(), absTarget.toLowerCase())
        : relative(handoffsDir, absTarget);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel) && !rel.includes("/") && !rel.includes("\\")) {
        if (rel.toLowerCase().endsWith(".md")) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isAgyTranscriptFile(targetPath, cwd, home = homedir()) {
  if (!targetPath) return false;
  try {
    const absTarget = normalizeCandidatePath(targetPath, cwd);
    const file = basename(absTarget).toLowerCase();
    if (file !== "transcript_full.jsonl" && file !== "transcript.jsonl") return false;
    const roots = [
      canonicalDir(join(home, ".gemini", "antigravity", "brain")),
      canonicalDir(join(home, ".gemini", "antigravity-cli", "brain")),
    ];
    for (const root of roots) {
      const rel = process.platform === "win32"
        ? relative(root.toLowerCase(), absTarget.toLowerCase())
        : relative(root, absTarget);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function evaluateToolUse(payload, mode = DEFAULT_MODE, opts = {}) {
  const stateDir = opts.stateDir ?? DEFAULT_STATE_DIR;
  const home = opts.home ?? homedir();
  const toolCall = payload?.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : null;
  const toolName = String(toolCall?.name || payload?.toolName || payload?.tool_name || payload?.name || "");
  const input = (toolCall?.args || payload?.toolInput || payload?.tool_input || payload?.args || {});

  const workspaceRoots = [];
  if (typeof payload?.cwd === "string" && payload.cwd) workspaceRoots.push(payload.cwd);
  if (Array.isArray(payload?.workspacePaths)) {
    for (const wp of payload.workspacePaths) {
      if (typeof wp === "string" && wp) workspaceRoots.push(wp);
    }
  }
  if (workspaceRoots.length === 0) workspaceRoots.push(process.cwd());
  const primaryCwd = workspaceRoots[0];

  // L0: Check SSRF metadata URLs on URL-reading tools
  for (const urlKey of ["Url", "url", "Uri", "uri"]) {
    const rawUrl = input?.[urlKey];
    if (typeof rawUrl === "string" && SSRF_BLOCKED_URL_RE.test(rawUrl)) {
      return { decision: "deny", reason: "Blocked SSRF metadata/credential URL by agy-fixpack L0 policy." };
    }
  }

  // L0: Check sensitive file paths on ANY tool & active global hook/git configs on write tools
  const pathCandidates = collectPathCandidates(input);
  for (const filePath of pathCandidates) {
    if (isSensitivePath(filePath, primaryCwd)) {
      return {
        decision: "deny",
        reason: `Blocked access to sensitive path (${filePath}) by agy-fixpack L0 policy.`,
      };
    }
    if (WRITE_TOOLS.has(toolName) && isSelfProtectedWritePath(filePath, primaryCwd)) {
      return {
        decision: "deny",
        reason: `Blocked write to agy-fixpack / git L0 self-protected path (${filePath}).`,
      };
    }
  }

  // L0 & L1 for command execution tools
  const command =
    typeof input.CommandLine === "string" ? input.CommandLine
    : typeof input.command === "string" ? input.command
    : null;

  if (command !== null) {
    const res = checkCommandSafety(command, 0, workspaceRoots, home);
    if (res.decision === "deny") {
      return { decision: "deny", reason: res.reason };
    }
    if (mode === "blacklist-only") {
      return { decision: "allow", reason: "Allowed (blacklist-only mode passed L0)" };
    }
    return { decision: res.decision, reason: res.reason };
  }

  if (mode === "blacklist-only") {
    return { decision: "allow", reason: "Allowed (blacklist-only mode)" };
  }

  // L1: Built-in UI / metadata / public-search tools (0ms fast-allow, never touch L2)
  if (META_SAFE_TOOLS.has(toolName)) {
    return { decision: "allow", reason: "Built-in read-only/meta tool fast-allowed" };
  }
  if (toolName === "manage_task" || toolName === "manage_subagents") {
    const action = String(input?.Action ?? input?.action ?? "").toLowerCase();
    if (action === "list" || action === "status") {
      return { decision: "allow", reason: `Read-only ${toolName}(${action}) fast-allowed` };
    }
  }

  // L1: Deterministic safe whitelist for workspace reads/writes, managed handoffs, and agy transcripts
  if (READ_ONLY_TOOLS.has(toolName)) {
    const isFileReader = toolName === "read_file" || toolName === "view_file";
    if (
      pathCandidates.length === 0 ||
      pathCandidates.every(
        (p) =>
          isInsideAnyWorkspace(p, workspaceRoots) ||
          (isFileReader && (isManagedHandoffFile(p, primaryCwd, stateDir) || isAgyTranscriptFile(p, primaryCwd, home))),
      )
    ) {
      return { decision: "allow", reason: "Workspace read-only tool fast-allowed" };
    }
    return { decision: "ask", reason: "Read outside workspace requires review" };
  }

  if (
    WRITE_TOOLS.has(toolName) &&
    pathCandidates.length > 0 &&
    !pathCandidates.some((p) => isSensitiveWorkflowPath(p, primaryCwd)) &&
    pathCandidates.every(
      (p) =>
        isInsideAnyWorkspace(p, workspaceRoots) ||
        ((toolName === "write_file" || toolName === "write_to_file") && isManagedHandoffFile(p, primaryCwd, stateDir)),
    )
  ) {
    return { decision: "allow", reason: "Workspace-scoped or agy-fixpack handoff file edit fast-allowed" };
  }

  return { decision: "ask", reason: "Grey-zone tool use deferred to user/default policy" };
}

/**
 * Full 4-layer whitelist-escalation evaluation (L0 -> L1 -> L2 -> L3):
 * - L0 (narrow catastrophic hard-deny) & L1 (deterministic safe whitelist) execute synchronously in 0ms.
 * - L2 (optional reasoning-blind & output-blind LLM judge) extends the whitelist for aligned low-risk grey-zone actions.
 * - L3 (configurable fallback: `ask` native human approval or `deny` strict unattended) handles anything not approved by L1/L2.
 */
export async function evaluateToolUseWithJudge(payload, mode = DEFAULT_MODE, opts = {}) {
  const syncResult = evaluateToolUse(payload, mode, opts);
  if (syncResult.decision !== "ask") {
    return syncResult;
  }
  const stateDir = opts.stateDir ?? DEFAULT_STATE_DIR;
  const judgeMod = await loadJudgeModule();
  if (!judgeMod) {
    return syncResult;
  }
  const judgeConfig = opts.judgeConfig ?? judgeMod.loadJudgeConfig(stateDir, opts.env ?? process.env);
  const l3Fallback = judgeConfig?.fallback === "deny" ? "deny" : "ask";
  if (!judgeConfig?.enabled) {
    if (l3Fallback === "deny") {
      return {
        decision: "deny",
        reason: `${syncResult.reason} (L3 fallback=deny)`,
      };
    }
    return syncResult;
  }
  const judged = await judgeMod.evaluateGreyZoneWithLlm(payload, judgeConfig, {
    stateDir,
    home: opts.home,
    env: opts.env,
    fetchImpl: opts.fetchImpl,
    transcriptPath: opts.transcriptPath,
    platform: opts.platform,
    now: opts.now,
  });
  return { decision: judged.decision, reason: judged.reason };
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
    // Antigravity >= 1.4.3 treats `{}` from PreToolUse as DENY; always emit explicit allow for internal summarizer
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
  const result = await evaluateToolUseWithJudge(payload);
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (isMainModule()) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({ decision: "ask" }) + "\n");
  });
}
