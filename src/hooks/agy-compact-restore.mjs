#!/usr/bin/env node
// Zero-dependency PreInvocation hook: after agy compacts a conversation (its own automatic compaction, a threshold
// set through AGY_CLI_AUTO_COMPACT_OVERRIDE, or `/compact`), add once the hard state agy's summary does not carry.
//
// Measured on agy 1.5.22: compaction writes a `CHECKPOINT` step into the same transcript (same conversation ID).
// Its summary already lists the user's requests, the work state, subagents and background tasks; it lacks the
// workspace facts. Before the next model call this hook injects one system message with git status, the diff stat,
// files edited before the checkpoint, recent failing commands and any recent user messages the summary does not
// quote. An injected system message stays in the conversation, so one injection per CHECKPOINT is enough.
//
// Stdin: PreInvocation payload. Stdout: {} or { injectSteps: [{ systemMessage: { systemMessage } }] }.

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const RESTORE_MARKER = "[AGY-FIXPACK POST-COMPACT STATE";
const TAIL_BYTES = 8 * 1024 * 1024;
const ERROR_LINE_RE = /(?:error|exception|failed|exit code [1-9]|traceback|panic|ERR!|TS\d{4})/i;
const EDIT_TOOLS = new Set(["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]);
const COMMAND_TOOLS = new Set(["run_command", "bash", "execute_command"]);
const MAX_MESSAGE_CHARS = 12_000;

function parseStrArg(flag, fallback = "") {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function readStdin() {
  return new Promise((resolvePromise) => {
    let data = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { process.stdin.pause(); } catch {}
      try { process.stdin.destroy?.(); } catch {}
      resolvePromise(data);
    };
    const timer = setTimeout(finish, 1500);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      const t = data.trim();
      if (t.startsWith("{") && t.endsWith("}")) {
        try { JSON.parse(t); finish(); } catch {}
      }
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function readTail(file, maxBytes) {
  let fd;
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fd = openSync(file, "r");
    readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString("utf8");
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
    return text;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

/** Transcript steps (same rules as the daemon's parser: DONE steps only, a rewritten index replaces later ones). */
export function parseSteps(rawJsonl) {
  const steps = [];
  for (const line of String(rawJsonl).split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let o;
    try { o = JSON.parse(t); } catch { continue; }
    const stepIndex = Number(o.step_index);
    const type = typeof o.type === "string" ? o.type : "";
    if (!Number.isSafeInteger(stepIndex) || stepIndex < 0 || !type) continue;
    if (o.status && o.status !== "DONE") continue;
    while (steps.length > 0 && steps[steps.length - 1].stepIndex >= stepIndex) steps.pop();
    const toolCalls = Array.isArray(o.tool_calls)
      ? o.tool_calls
          .filter((c) => c && typeof c.name === "string")
          .map((c) => ({ name: c.name, args: c.args && typeof c.args === "object" && !Array.isArray(c.args) ? c.args : {} }))
      : [];
    steps.push({
      stepIndex,
      type,
      content: typeof o.content === "string" ? o.content : "",
      error: typeof o.error === "string" && o.error.trim() ? o.error : null,
      toolCalls,
    });
  }
  return steps;
}

function resolveTranscript(payload) {
  const raw = payload?.transcriptPath || payload?.transcript_path;
  if (typeof raw === "string" && raw) {
    if (basename(raw) === "transcript.jsonl") {
      const full = join(dirname(raw), "transcript_full.jsonl");
      if (existsSync(full)) return full;
    }
    return raw;
  }
  return null;
}

function userText(content) {
  return String(content)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .replace(/<\/?USER_REQUEST>/g, "")
    .trim();
}

function isCompactCommand(text) {
  return /^\s*\/compact\b/.test(userText(text));
}

function isFixpackMarker(text) {
  return /^\[AGY_(?:FIXPACK|NEXT)_[A-Z_]+:/.test(text) || text.startsWith("[AGY-FIXPACK");
}

function git(cwd, args) {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Where to restore: the index of the newest CHECKPOINT, unless a restore message already follows it.
 * Returns null when there is nothing to do.
 */
export function pendingCheckpoint(steps) {
  let cp = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i].type === "CHECKPOINT") {
      cp = i;
      break;
    }
  }
  if (cp < 0) return null;
  for (let i = cp + 1; i < steps.length; i += 1) {
    if (steps[i].content.includes(RESTORE_MARKER)) return null;
  }
  return cp;
}

/** The system message for the CHECKPOINT at `cpIdx`, or null when there is nothing worth adding. */
export function buildRestoreMessage(steps, cpIdx, cwd, gitRunner = git) {
  const checkpoint = steps[cpIdx];
  const prevCp = (() => {
    for (let i = cpIdx - 1; i >= 0; i -= 1) if (steps[i].type === "CHECKPOINT") return i;
    return -1;
  })();
  const span = steps.slice(prevCp + 1, cpIdx);

  const modified = [];
  const commands = [];
  const errors = [];
  for (let i = 0; i < span.length; i += 1) {
    const st = span[i];
    for (const call of st.toolCalls) {
      if (EDIT_TOOLS.has(call.name)) {
        const p = String(call.args.Path ?? call.args.AbsolutePath ?? call.args.TargetFile ?? call.args.file_path ?? "").trim();
        if (p) {
          const at = modified.indexOf(p);
          if (at >= 0) modified.splice(at, 1);
          modified.push(p);
        }
      }
      if (COMMAND_TOOLS.has(call.name)) {
        const cmd = String(call.args.CommandLine ?? call.args.command ?? "").trim();
        const res = span[i + 1]?.type === "GENERIC" ? span[i + 1] : null;
        const err = res ? (res.error ?? res.content.split("\n").find((l) => ERROR_LINE_RE.test(l)) ?? null) : null;
        if (cmd && err) commands.push(`\`${cmd.slice(0, 160)}\` -> ${String(err).trim().slice(0, 200)}`);
      }
    }
    if (st.type === "GENERIC" && st.error) errors.push(st.error.trim().slice(0, 200));
  }

  // Recent user messages the summary does not quote verbatim (agy's list may be cut short in long sessions).
  const quoted = checkpoint.content;
  const missing = [];
  for (let i = span.length - 1; i >= 0 && missing.length < 5; i -= 1) {
    if (span[i].type !== "USER_INPUT") continue;
    const text = userText(span[i].content);
    if (!text || isFixpackMarker(text) || text.startsWith("/")) continue;
    if (quoted.includes(text.slice(0, 200))) continue;
    missing.unshift(text.length > 1500 ? `${text.slice(0, 1500)} …` : text);
  }

  const status = gitRunner(cwd, ["status", "--short", "--branch"]);
  const diffStat = gitRunner(cwd, ["diff", "--stat"]);

  const lines = [
    `${RESTORE_MARKER} — checkpoint step ${checkpoint.stepIndex}]`,
    "Facts recorded by agy-fixpack right after this conversation was compacted. Treat them as verified current state:",
    "do not re-read files or re-run commands only to confirm them.",
  ];
  if (status) lines.push("", "## git status", "```", status.slice(0, 2_500), "```");
  if (diffStat) lines.push("", "## git diff --stat", "```", diffStat.slice(0, 2_500), "```");
  if (modified.length > 0) lines.push("", "## Files edited before the compaction", ...modified.slice(-25).map((f) => `- \`${f}\``));
  if (commands.length > 0) lines.push("", "## Recent failing commands", ...commands.slice(-8).map((c) => `- ${c}`));
  if (errors.length > 0 && commands.length === 0) lines.push("", "## Recent tool errors", ...errors.slice(-5).map((e) => `- ${e}`));
  if (missing.length > 0) lines.push("", "## Recent user messages (verbatim)", ...missing.map((m) => `- ${m.replace(/\n/g, "\n  ")}`));
  if (lines.length === 3) return null;
  const text = lines.join("\n");
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}\n…` : text;
}

function markerFile(stateDir, conversationId) {
  if (!stateDir || !conversationId) return null;
  let dir = String(stateDir).replace(/[\\/]+$/, "");
  if (!/^(?:agy-fixpack|agy-fi~\d+)$/i.test(basename(dir))) dir = join(dir, "agy-fixpack");
  return join(dir, "compact-restore", `${String(conversationId).replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
}

export function evaluateCompactRestore(payload, options = {}) {
  if (!payload || typeof payload !== "object") return {};
  const last = payload.lastUserInput ?? payload.last_user_input;
  // Subagents carry an empty lastUserInput (measured); they have no workspace state of their own to restore.
  if (typeof last === "string" && last.trim() === "") return {};
  const transcript = resolveTranscript(payload);
  if (!transcript || !existsSync(transcript)) return {};
  const steps = parseSteps(readTail(transcript, options.tailBytes ?? TAIL_BYTES));
  const cpIdx = pendingCheckpoint(steps);
  if (cpIdx === null) return {};
  // The `/compact` input itself also fires PreInvocation, before its CHECKPOINT exists: skip while the newest
  // `/compact` has no CHECKPOINT after it. `lastUserInput` alone cannot tell: it stays "/compact" when the next turn is
  // started by a background task finishing (a SYSTEM_MESSAGE, not a user message), and that turn needs the restore.
  if (typeof last === "string" && isCompactCommand(last)) {
    let compactIdx = -1;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      if (steps[i].type === "USER_INPUT" && isCompactCommand(steps[i].content)) {
        compactIdx = i;
        break;
      }
    }
    if (compactIdx < 0 || compactIdx > cpIdx) return {};
  }

  // The injected step reaches the transcript asynchronously; never inject twice for the same checkpoint.
  const convId = payload.conversationId || payload.conversation_id || null;
  const marker = markerFile(options.stateDir ?? "", convId);
  const cpStep = steps[cpIdx].stepIndex;
  if (marker) {
    try {
      if (JSON.parse(readFileSync(marker, "utf8")).checkpoint === cpStep) return {};
    } catch {}
  }

  const cwd = payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : null) || process.cwd();
  const message = buildRestoreMessage(steps, cpIdx, cwd, options.gitRunner);
  if (marker) {
    try {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, JSON.stringify({ checkpoint: cpStep, at: Date.now() }) + "\n", "utf8");
    } catch {}
  }
  if (!message) return {};
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const target = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === "win32" ? import.meta.url.toLowerCase() === target.toLowerCase() : import.meta.url === target;
}

async function main() {
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {}
  const result = evaluateCompactRestore(payload, { stateDir: parseStrArg("--state-dir", process.env.AGY_FIXPACK_STATE_DIR || "") });
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (isMainModule()) {
  main().catch(() => process.stdout.write("{}\n"));
}
