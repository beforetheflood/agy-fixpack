#!/usr/bin/env node
// Zero-dependency SessionStart + PreInvocation hook for agy-fixpack: records which agy conversation a herdr pane runs.
// Stdin (camelCase protojson): { conversationId, workspacePaths, transcriptPath, artifactDirectoryPath, modelName, cwd,
// hookEventName, lastUserInput, ... }. Stdout: {}.
//
// Measured on agy 1.5.20:
// - `agy --conversation <id>` / `agy -c` resume a conversation without any SessionStart, so PreInvocation (fired before
//   every model call) also runs this hook and fills in or corrects the binding.
// - A subagent fires SessionStart and PreInvocation from the same process (same pane env) with its own conversationId
//   and `lastUserInput: ""`; the main conversation always carries the user's prompt there. Subagent events never touch
//   the pane binding.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// How long since the last write to transcript.jsonl (with no transcript_full.jsonl beside it) before the
// binding uses the compact transcript instead of the full one.
const COMPACT_ONLY_GRACE_MS = 2_000;

function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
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

function defaultBindingDir() {
  const fromArg = parseArg("--binding-dir");
  if (fromArg) return fromArg;
  if (process.env.AGY_FIXPACK_BINDING_DIR) return process.env.AGY_FIXPACK_BINDING_DIR;
  if (process.env.AGY_NEXT_BINDING_DIR) return process.env.AGY_NEXT_BINDING_DIR;
  if (process.env.AGY_FIXPACK_STATE_DIR) return join(resolvePluginDir(process.env.AGY_FIXPACK_STATE_DIR), "bindings");
  return join(homedir(), ".local", "state", "agy-fixpack", "bindings");
}

function extractString(obj, keys) {
  for (const key of keys) {
    const val = obj?.[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return null;
}

export function resolveFullTranscriptPath(rawTranscriptPath, appDataDir, sessionId) {
  if (rawTranscriptPath) {
    if (basename(rawTranscriptPath) === "transcript.jsonl") {
      // agy writes transcript_full.jsonl and transcript.jsonl together, often only after SessionStart fired,
      // so keep pointing at the full file unless the compact one was last written a while ago with no full file (a layout
      // without the full transcript), in which case the binding must not name a file that never appears.
      const full = join(dirname(rawTranscriptPath), "transcript_full.jsonl");
      if (!existsSync(full)) {
        try {
          if (Date.now() - statSync(rawTranscriptPath).mtimeMs > COMPACT_ONLY_GRACE_MS) return rawTranscriptPath;
        } catch {}
      }
      return full;
    }
    return rawTranscriptPath;
  }
  return join(appDataDir, "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
}

export function buildBindingRecord(payload, env = process.env) {
  const sessionId =
    extractString(payload, ["conversationId", "conversation_id", "sessionId", "session_id"]) ||
    env.ANTIGRAVITY_CONVERSATION_ID ||
    env.AGY_CONVERSATION_ID ||
    null;

  if (!sessionId) return null;

  const rawTranscript = extractString(payload, ["transcriptPath", "transcript_path"]);
  const appDataDir =
    extractString(payload, ["appDataDir", "app_data_dir"]) ||
    env.ANTIGRAVITY_APP_DATA_DIR ||
    join(homedir(), ".gemini", "antigravity-cli");

  const transcriptPath = resolveFullTranscriptPath(rawTranscript, appDataDir, sessionId);
  const paneId =
    extractString(payload, ["paneId", "pane_id"]) ||
    env.HC_TERMINAL_ID ||
    env.HERDR_PANE_ID ||
    env.HERDR_TERMINAL_ID ||
    env.HC_PANE_ID ||
    null;

  const cwd =
    extractString(payload, ["cwd", "working_directory"]) ||
    (Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === "string" ? payload.workspacePaths[0] : null) ||
    process.cwd();

  // Never record `process.ppid` as the agy PID: agy runs hooks inside a short-lived
  // `cmd.exe /c` (Windows) or `sh -c` (POSIX) wrapper that exits immediately after the hook finishes.
  const rawAgyPid = typeof env.AGY_PID === "string" ? env.AGY_PID.trim() : "";
  const parsedAgyPid = rawAgyPid ? Number(rawAgyPid) : NaN;
  const hasExplicitAgyPid = Number.isSafeInteger(parsedAgyPid) && parsedAgyPid > 1;
  const pid = hasExplicitAgyPid ? parsedAgyPid : 0;
  const pidSource = hasExplicitAgyPid ? "agy-env" : "none";

  return {
    version: 2,
    sessionId,
    root: appDataDir,
    transcriptPath,
    paneId,
    pid,
    pidSource,
    cwd,
    updatedAt: Date.now(),
    isoTime: new Date().toISOString(),
  };
}

/**
 * True for events that belong to a subagent rather than the pane's main conversation. agy passes the main
 * conversation's prompt in `lastUserInput` and an empty string for a subagent; older agy builds omit the field, and
 * those payloads count as the main conversation.
 */
export function isSubagentPayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.isSubagent === true || payload.is_subagent === true) return true;
  for (const key of ["parentConversationId", "parent_conversation_id"]) {
    if (typeof payload[key] === "string" && payload[key].trim()) return true;
  }
  const last = payload.lastUserInput ?? payload.last_user_input;
  return typeof last === "string" && last.trim() === "";
}

// PreInvocation fires before every model call; rewriting an unchanged binding that often is pointless. Refresh it at
// least this often so `updatedAt` stays inside the daemon's freshness window during a long session.
const REFRESH_UNCHANGED_MS = 10 * 60_000;

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function writeJsonAtomic(target, value) {
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(tmp, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n", "utf8");
    renameSync(tmp, target);
    return true;
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
    return false;
  }
}

/** Writes `pane-<id>.json` unless it already names this conversation and was written recently. */
export function writePaneBinding(record, dir, nowMs = Date.now()) {
  if (!record || !record.paneId) return false;
  const target = join(dir, `pane-${record.paneId.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
  const prev = readJson(target);
  if (
    prev &&
    prev.sessionId === record.sessionId &&
    prev.transcriptPath === record.transcriptPath &&
    prev.cwd === record.cwd &&
    typeof prev.updatedAt === "number" &&
    nowMs - prev.updatedAt < REFRESH_UNCHANGED_MS
  ) {
    return false;
  }
  return writeJsonAtomic(target, record);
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
    // Non-JSON stdin: fall back to environment variables only.
  }

  // A subagent shares the pane env with its parent; recording it would point the daemon at the wrong transcript.
  const record = isSubagentPayload(payload) ? null : buildBindingRecord(payload);
  // If launched by Tier-2 headless relay with AGY_FIXPACK_SESSION_FILE, record the active physical sessionId
  const sessionOut = process.env.AGY_FIXPACK_SESSION_FILE;
  if (record && sessionOut && sessionOut.trim()) {
    const target = sessionOut.trim();
    const prev = readJson(target);
    if (!prev || prev.conversationId !== record.sessionId || prev.transcriptPath !== record.transcriptPath) {
      writeJsonAtomic(
        target,
        JSON.stringify({ conversationId: record.sessionId, transcriptPath: record.transcriptPath, updatedAt: record.updatedAt }) + "\n",
      );
    }
  }
  if (record && record.paneId) writePaneBinding(record, defaultBindingDir());

  process.stdout.write("{}\n");
}

if (isMainModule()) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
