#!/usr/bin/env node
// Zero-dependency SessionStart hook for agy-fixpack.
// Follows Antigravity official camelCase protojson SessionStart contract:
// - Stdin: { conversationId, workspacePaths, transcriptPath, artifactDirectoryPath, modelName, cwd, hookEventName }
// - Stdout: {}

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  if (process.env.OVIS_STATE_DIR) return join(resolvePluginDir(process.env.OVIS_STATE_DIR), "bindings");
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
    process.stdout.write("{}\n");
    return;
  }
  const raw = await readStdin();
  let payload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    // Non-JSON stdin: fall back to environment variables only.
  }

  const record = buildBindingRecord(payload);
  // If launched by Tier-2 headless relay with AGY_FIXPACK_SESSION_FILE, record the active physical sessionId
  const sessionOut = process.env.AGY_FIXPACK_SESSION_FILE;
  if (record && sessionOut && sessionOut.trim()) {
    const target = sessionOut.trim();
    const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(
        tmp,
        JSON.stringify({ conversationId: record.sessionId, transcriptPath: record.transcriptPath, updatedAt: record.updatedAt }) + "\n",
        "utf8",
      );
      renameSync(tmp, target);
    } catch {
      try { rmSync(tmp, { force: true }); } catch {}
    }
  }
  if (record && record.paneId) {
    const dir = defaultBindingDir();
    const file = `pane-${record.paneId.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`;
    const target = join(dir, file);
    const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", "utf8");
      renameSync(tmp, target);
    } catch {
      try { rmSync(tmp, { force: true }); } catch {}
    }
  }

  process.stdout.write("{}\n");
}

if (isMainModule()) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
