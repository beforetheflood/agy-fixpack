#!/usr/bin/env node
// Zero-dependency bounded CLI output filter for agy-fixpack.
// Invoked transparently via PreToolUse `overwrite` with the original command in plain text (`--cmd` / `--cmd-env`;
// legacy `--b64` is still accepted). Never encode: agy's cloud safety monitor flags encoded commands as obfuscation.
// preserving exact exit codes while capping output <= 7,900 B (<= 8,800 B with host banner).

import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_FILTERED_OUTPUT_BYTES = 7_900;
const MAX_HEAD_CAPTURE_BYTES = 2 * 1024 * 1024; // 2 MiB head cap
const TAIL_RING_BYTES = 64 * 1024; // 64 KiB tail ring buffer

// Strip false-positive clauses like "0 errors", "0 fail", "0 failed", "errors: 0" before matching failure lines
const ZERO_ERROR_CLAUSE_RE =
  /(?:\b0\s+(?:errors?|failures?|failed|fail|fatals?|warnings?|problems?|issues?)\b|\b(?:errors?|failures?|failed|fail|fatals?|warnings?|problems?|issues?)\s*[:=]\s*0\b)/gi;
const FAILURE_LINE_RE =
  /(?:^|\b)(?:FAIL(?:ED)?|ERROR|AssertionError|TypeError|ReferenceError|SyntaxError|Expected:|Received:|Traceback|panic:|exit code [1-9]|✗|×|\(fail\)|error TS\d+|ERR!|EACCES|ENOENT|FATAL)(?:\b|$)/i;
const PASS_NOISE_RE = /^\s*(?:\(pass\)|PASS\b|✓|ok\s+\d+|Running\s+\d+\s+tests?|\.{3,})\b/;

/**
 * Strips ANSI escape sequences and resolves `\r` / `\x1B[2K` carriage-return overwrites
 * so progress spinners (Vite, Vitest, Cargo, Docker) do not waste inline byte budget.
 */
export function normalizeTerminalOutput(raw) {
  if (typeof raw !== "string" || !raw) return "";
  // Normalize CRLF -> LF first so bare `\r` exclusively represents in-place line overwrites
  const lf = raw.replace(/\r\n/g, "\n");
  // Strip CSI/OSC ANSI escapes (preserving \x1B[2K semantics via \r collapse)
  const noAnsi = lf
    .replace(/\x1B\[2K/g, "\r")
    .replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, "");
  const lines = noAnsi.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes("\r")) {
      const parts = line.split("\r");
      // Keep the last non-empty overwrite segment (or empty if intentionally cleared)
      let kept = parts[parts.length - 1] ?? "";
      if (!kept) {
        for (let j = parts.length - 2; j >= 0; j -= 1) {
          if (parts[j]) { kept = parts[j]; break; }
        }
      }
      lines[i] = kept;
    }
  }
  return lines.join("\n");
}

function sliceUtf8Head(text, maxBytes) {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let endIdx = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    endIdx += ch.length;
  }
  return text.slice(0, endIdx);
}

function sliceUtf8Tail(text, maxBytes) {
  if (maxBytes <= 0 || !text) return "";
  // Every UTF-16 code unit encodes to >= 1 UTF-8 byte, so slicing the last (maxBytes + 2)
  // code units is guaranteed to cover >= maxBytes UTF-8 bytes in O(maxBytes) time.
  let windowStart = Math.max(0, text.length - (maxBytes + 2));
  if (windowStart > 0) {
    const code = text.charCodeAt(windowStart);
    if (code >= 0xdc00 && code <= 0xdfff) windowStart += 1;
  }
  const chars = [...text.slice(windowStart)];
  let bytes = 0;
  let startChar = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const chBytes = Buffer.byteLength(chars[i], "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    startChar = i;
  }
  return chars.slice(startChar).join("");
}

function snapHeadToNewline(head, budgetBytes) {
  const nl = head.lastIndexOf("\n");
  if (nl > 0 && Buffer.byteLength(head.slice(0, nl), "utf8") >= budgetBytes * 0.5) {
    return head.slice(0, nl);
  }
  return head;
}

function snapTailToNewline(tail, budgetBytes) {
  const nl = tail.indexOf("\n");
  if (nl >= 0 && Buffer.byteLength(tail.slice(nl + 1), "utf8") >= budgetBytes * 0.5) {
    return tail.slice(nl + 1);
  }
  return tail;
}

function isRealFailureLine(line) {
  const scrubbed = line.replace(ZERO_ERROR_CLAUSE_RE, "");
  return FAILURE_LINE_RE.test(scrubbed);
}

function extractFailureDigest(cleanText, maxBytes = MAX_FILTERED_OUTPUT_BYTES) {
  const lines = cleanText.split("\n");
  const important = [];
  const failureOnly = [];
  let failCount = 0;
  let suppressedPass = 0;
  let lastAdded = -1;

  for (let i = 0; i < lines.length; i += 1) {
    if (isRealFailureLine(lines[i])) {
      failCount += 1;
      failureOnly.push(`${i + 1}: ${lines[i]}`);
      const start = Math.max(lastAdded + 1, i - 1);
      const end = Math.min(lines.length - 1, i + 3);
      if (start > lastAdded + 1 && important.length > 0) important.push("---");
      for (let j = start; j <= end; j += 1) {
        important.push(`${j + 1}: ${lines[j]}`);
        lastAdded = j;
      }
    } else if (PASS_NOISE_RE.test(lines[i])) {
      suppressedPass += 1;
    }
  }

  if (failCount === 0) return null;
  // Tight caps (e.g. capBytes=512..1024): prioritize the exact failure lines first so FATAL/ERROR lines are never sliced out
  if (maxBytes <= 1024) {
    const shortHeader = `[agy-fixpack: ${lines.length}L, ${failCount} fail]`;
    const tailCompact = lines.slice(-3).join("\n");
    return `${shortHeader}\n${failureOnly.slice(0, 12).join("\n")}\n[tail]\n${tailCompact}`;
  }
  const tail = lines.slice(-20).join("\n");
  const header = `[agy-fixpack filtered: ${lines.length} lines, ${failCount} failure match(es), ${suppressedPass} pass line(s) collapsed]`;
  return `${header}\n${important.slice(0, 120).join("\n")}\n[tail]\n${tail}`;
}

/**
 * Normalizes ANSI/CR spinners, extracts failure digests when present, and folds oversized
 * payloads with newline-aligned head/tail UTF-8 slicing strictly `<= maxBytes`.
 */
export function compressCliOutput(rawText, maxBytes = MAX_FILTERED_OUTPUT_BYTES) {
  if (typeof rawText !== "string") return { trimmed: false, text: "" };
  const clean = normalizeTerminalOutput(rawText);
  const byteLen = Buffer.byteLength(clean, "utf8");
  if (byteLen <= maxBytes) return { trimmed: false, text: clean };

  const digest = extractFailureDigest(clean, maxBytes);
  let candidate = digest ?? clean;
  if (Buffer.byteLength(candidate, "utf8") > maxBytes) {
    const banner = `\n... [agy-fixpack trimmed ${byteLen - maxBytes}B; cap ${maxBytes}B] ...\n`;
    const bannerBytes = Buffer.byteLength(banner, "utf8");
    const avail = Math.max(0, maxBytes - bannerBytes);
    if (avail === 0) {
      candidate = sliceUtf8Head(candidate, maxBytes);
    } else {
      // Failure digests keep their failure lines at the top, so favor head (65%) when a failure digest overflows a tight cap
      const headRatio = digest ? 0.65 : 0.38;
      const headBudget = Math.floor(avail * headRatio);
      const tailBudget = avail - headBudget;
      const head = snapHeadToNewline(sliceUtf8Head(candidate, headBudget), headBudget);
      const tail = snapTailToNewline(sliceUtf8Tail(candidate, tailBudget), tailBudget);
      candidate = `${head}${banner}${tail}`;
    }
  }
  return { trimmed: true, text: candidate };
}

export function decodeBase64UrlCommand(raw) {
  const body = raw.startsWith("b:") ? raw.slice(2) : raw;
  const padded = body.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (body.length % 4)) % 4);
  return Buffer.from(padded, "base64").toString("utf8");
}

export function encodeBase64UrlCommand(command) {
  const b64 = Buffer.from(command, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `b:${b64}`;
}

function decodeTailRingUtf8(buf) {
  // Skip up to 3 leading UTF-8 continuation bytes (10xxxxxx) if ring slice split a multi-byte char
  let offset = 0;
  while (offset < buf.length && offset < 3 && (buf[offset] & 0xc0) === 0x80) {
    offset += 1;
  }
  return buf.subarray(offset).toString("utf8");
}

function buildPowerShellCommand(command) {
  // Force UTF-8 output (no BOM) and propagate exact native exit code ($LASTEXITCODE) or cmdlet failure ($?)
  return [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$global:LASTEXITCODE = 0",
    command,
    "if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "if (-not $?) { exit 1 }",
    "exit 0",
  ].join("\n");
}

/** Plain, human-readable wrapper (no base64: agy's own safety monitor flags encoded commands as obfuscation). */
export const FILTER_CMD_ENV = "AGY_FIXPACK_FILTER_CMD";

function quotePosix(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

// PowerShell treats the typographic single quotes U+2018..U+201B exactly like `'` (they open, close and escape
// single-quoted strings), so every one of them is doubled, not only the ASCII quote.
const PWSH_SINGLE_QUOTE_RE = /['‘’‚‛]/g;

export function quotePwshSingle(s) {
  return `'${String(s).replace(PWSH_SINGLE_QUOTE_RE, "$&$&")}'`;
}

/** Quoting of the cli-filter.mjs path, shared by the wrapper and the managed settings.json allow rule. */
export function quoteFilterScriptPath(filterScriptPath, platform = process.platform) {
  return platform === "win32" ? quotePwshSingle(filterScriptPath) : quotePosix(filterScriptPath);
}

// Windows PowerShell 5.1 (and 7.x in Legacy argument mode) does not escape an embedded `"` when it builds node's
// command line, and a trailing `\` would escape the closing quote it adds. Typographic quotes are refused too, so the
// gate's parser and PowerShell can never disagree on where the single-quoted literal ends.
const WIN_ARG_UNSAFE_RE = /["“”„‘’‚‛]|\\$/;

/** True when `command` survives being passed by PowerShell to node as one native-command argument. */
export function isWindowsArgSafe(command) {
  return typeof command === "string" && command.length > 0 && !WIN_ARG_UNSAFE_RE.test(command);
}

/**
 * Plain-text wrapper: one simple command starting with `node <script>` on every platform. agy matches a
 * `command(<prefix>)` allow rule per shell statement after word splitting and quote removal, and every statement of a
 * compound command has to match, so a leading `$env:X=...;` or a trailing `; exit ...` statement would make the
 * managed rule miss. The script path is quoted the same way here and in the allow rule.
 */
export function buildFilteredCommandLine(command, filterScriptPath, capBytes, platform = process.platform) {
  const quote = platform === "win32" ? quotePwshSingle : quotePosix;
  return `node ${quoteFilterScriptPath(filterScriptPath, platform)} --cap-bytes ${capBytes} --cmd ${quote(command)}`;
}

/** Windows PATH entries, with the surrounding double quotes Windows allows around an entry removed. */
export function splitWindowsPath(pathValue) {
  return String(pathValue || "")
    .split(";")
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1").trim())
    .filter(Boolean);
}

function resolveInnerShell() {
  if (process.platform === "win32") {
    // Prefer PowerShell 7 when present (supports `&&`/`||`), else Windows PowerShell 5.1.
    for (const dir of splitWindowsPath(process.env.PATH)) {
      if (existsSync(join(dir, "pwsh.exe"))) return "pwsh.exe";
    }
    return "powershell.exe";
  }
  // Match the user's shell like agy does; bash-isms break under /bin/sh (dash on Debian/Ubuntu).
  const sh = process.env.SHELL || "";
  if (/\/(?:bash|zsh|ksh|sh|dash)$/.test(sh) && existsSync(sh)) return sh;
  for (const cand of ["/bin/bash", "/usr/bin/bash", "/bin/zsh", "/bin/sh"]) if (existsSync(cand)) return cand;
  return "/bin/sh";
}

function runWrappedCommand(command, capBytes) {
  return new Promise((resolvePromise) => {
    const isWin = process.platform === "win32";
    const shell = resolveInnerShell();
    const shellArgs = isWin
      ? ["-NoProfile", "-NonInteractive", "-Command", buildPowerShellCommand(command)]
      : ["-c", command];

    const child = spawn(shell, shellArgs, {
      stdio: ["inherit", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
    });

    const headChunks = [];
    let headBytes = 0;
    let overflowed = false;
    let tailBuf = Buffer.alloc(0);

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!overflowed && headBytes + buf.length <= MAX_HEAD_CAPTURE_BYTES) {
        headChunks.push(buf);
        headBytes += buf.length;
      } else {
        overflowed = true;
        const combined = tailBuf.length > 0 ? Buffer.concat([tailBuf, buf]) : buf;
        tailBuf = combined.length > TAIL_RING_BYTES ? combined.subarray(combined.length - TAIL_RING_BYTES) : combined;
      }
    };

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    child.on("error", (err) => {
      process.stderr.write(`[agy-fixpack cli-filter] spawn failed: ${err.message}\n`);
      resolvePromise(127);
    });

    child.on("close", (code, signal) => {
      let fullText = Buffer.concat(headChunks).toString("utf8");
      if (overflowed && tailBuf.length > 0) {
        fullText += `\n... [agy-fixpack capture >2MiB; showing trailing 64KiB] ...\n${decodeTailRingUtf8(tailBuf)}`;
      }
      // Reserve 1 byte when adding trailing newline so emitted stdout stays strictly <= capBytes
      const effectiveCap = capBytes > 64 ? capBytes - 1 : capBytes;
      const { text } = compressCliOutput(fullText, effectiveCap);
      if (text) {
        const out = text.endsWith("\n") ? text : `${text}\n`;
        process.stdout.write(Buffer.byteLength(out, "utf8") <= capBytes ? out : text);
      }
      resolvePromise(typeof code === "number" ? code : signal ? 128 : 1);
    });
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const target = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === "win32"
    ? import.meta.url.toLowerCase() === target.toLowerCase()
    : import.meta.url === target;
}

const CLI_FLAGS = new Set(["--cap-bytes", "--cmd", "--cmd-env", "--b64"]);

/**
 * Strict argv parser: only known `--flag value` pairs, each at most once, and exactly one command source. Anything
 * else is refused, so an appended second `--cmd` can never replace the command the permission gate reviewed.
 */
export function parseCliFilterArgs(argv) {
  const seen = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!CLI_FLAGS.has(flag) || i + 1 >= argv.length || seen.has(flag)) {
      return { ok: false, reason: `unexpected argument ${JSON.stringify(flag)}` };
    }
    seen.set(flag, argv[i + 1]);
  }
  const sources = ["--cmd", "--cmd-env", "--b64"].filter((f) => seen.has(f));
  if (sources.length !== 1) return { ok: false, reason: "exactly one of --cmd / --cmd-env / --b64 is required" };
  const capRaw = seen.get("--cap-bytes");
  if (capRaw !== undefined && !/^\d+$/.test(capRaw)) return { ok: false, reason: "--cap-bytes must be a number" };
  return {
    ok: true,
    cap: Number(capRaw) || MAX_FILTERED_OUTPUT_BYTES,
    cmd: seen.get("--cmd") ?? null,
    envName: seen.get("--cmd-env") ?? null,
    b64: seen.get("--b64") ?? null,
  };
}

if (isMainModule()) {
  const args = parseCliFilterArgs(process.argv.slice(2));
  if (!args.ok) {
    process.stderr.write(`[agy-fixpack cli-filter] ${args.reason}\n`);
    process.exit(2);
  }
  const command = args.cmd !== null ? args.cmd : args.envName ? process.env[args.envName] : decodeBase64UrlCommand(args.b64);
  if (!command) {
    process.stderr.write("[agy-fixpack cli-filter] missing --cmd / --cmd-env command\n");
    process.exit(2);
  }
  if (args.envName) delete process.env[args.envName];
  const exitCode = await runWrappedCommand(command, args.cap);
  // Windows PowerShell -Command flattens a native exit code to 0/1, so the exact code is also reported in the output.
  if (process.platform === "win32" && exitCode !== 0) process.stdout.write(`[agy-fixpack: exit code ${exitCode}]\n`);
  process.exit(exitCode);
}
