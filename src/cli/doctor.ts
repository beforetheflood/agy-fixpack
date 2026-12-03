#!/usr/bin/env bun
// Diagnostic CLI for agy-fixpack:
//   agy-fixpack doctor [--home <dir>] [--cwd <dir>] [--state-dir <dir>] [--lang zh|en] [--json]

import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  agyHooksFilePath,
  getHookInstallStatus,
  getStatusLineInstallStatus,
  type StatusLineInstallStatus,
} from "../core/agy-binding.ts";
import { getAgyShimStatus, type AgyShimStatus } from "../core/shim-manager.ts";
import { probeDaemonPid } from "../core/daemon-pid.ts";
import { getAgyFixpackState } from "../core/state.ts";
import type { HookInstallStatus, InstalledManifest, SafetyAlert, StatusLinePreset } from "../shared/types.ts";
import { detectCliLang, tr, type CliLang } from "./i18n.ts";
import { readInstalledManifest } from "./installer.ts";

export interface ToolchainEntry {
  name: string;
  found: boolean;
  path: string | null;
  version: string | null;
}

export interface CustomAgentFinding {
  path: string;
  scope: "gemini-global" | "agents-global" | "project";
}

export interface PrefixFileBudget {
  path: string;
  kind: "managed" | "user";
  bytes: number;
  asciiChars: number;
  cjkChars: number;
  otherChars: number;
  estimatedTokens: number;
}

export interface VolatileTaintFinding {
  hookKey: string;
  event: "SessionStart" | "PreInvocation";
  command: string;
  scriptPath: string | null;
  patterns: string[];
  reason: string;
}

export type CacheBucketLabel = "<60s" | "60-180s" | "180-300s" | "300-600s" | ">600s";

export interface CacheBucketStat {
  bucket: CacheBucketLabel;
  transitions: number;
  survived: number;
  survivalRatePct: number | null;
}

export interface CacheSurvivalHistogram {
  filesScanned: number;
  totalTransitions: number;
  totalSurvived: number;
  overallSurvivalRatePct: number | null;
  buckets: CacheBucketStat[];
}

export interface DoctorReport {
  checkedAt: string;
  home: string;
  projectDir: string;
  stateDir: string;
  toolchain: ToolchainEntry[];
  hooks: HookInstallStatus;
  statusline: StatusLineInstallStatus & {
    preset: StatusLinePreset;
    contextCap: number;
  };
  agyShim: AgyShimStatus & {
    precedesRealAgyOnPath: boolean;
    warning: string | null;
  };
  manifest: Pick<InstalledManifest, "preset" | "updatedAt" | "installedHookKeys" | "rulesFilePath" | "rulesMode"> | null;
  /** Runtime health findings (missing managed hooks, Tier-2 daemon down, unreachable L2 judge), each with a fix. */
  health: Array<{ id: string; message: string; fix: string }>;
  permissionPolicy: {
    toolPermission: string | null;
    agentMode: string | null;
    warning: string | null;
  };
  customAgents1890: {
    findings: CustomAgentFinding[];
    warning: string | null;
  };
  prefixBudget: {
    files: PrefixFileBudget[];
    totalBytes: number;
    totalAsciiChars: number;
    totalCjkChars: number;
    totalEstimatedTokens: number;
    hookTurn0Tokens: 0;
    warning: string | null;
  };
  volatileHookTaint: {
    parseError: string | null;
    findings: VolatileTaintFinding[];
  };
  cacheHistogram: CacheSurvivalHistogram;
  safetyAlerts: {
    count: number;
    recent: SafetyAlert[];
    alertsLogPath: string;
    daemonLogPath: string;
  };
}

export interface DoctorOptions {
  home?: string;
  projectDir?: string;
  stateDir?: string;
  shimDir?: string;
  env?: Record<string, string | undefined>;
}

const CJK_CHAR_RE =
  /[\u2E80-\u2EFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3100-\u312F\u3130-\u318F\u3190-\u31FF\u3200-\u32FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u;

export function estimateTokensCjkAware(text: string): {
  asciiChars: number;
  cjkChars: number;
  otherChars: number;
  estimatedTokens: number;
} {
  let asciiChars = 0;
  let cjkChars = 0;
  let otherChars = 0;
  let rawTokens = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f) {
      asciiChars += 1;
      rawTokens += 0.25;
    } else if (CJK_CHAR_RE.test(ch)) {
      cjkChars += 1;
      rawTokens += 1.25;
    } else {
      otherChars += 1;
      rawTokens += 1.0;
    }
  }

  return {
    asciiChars,
    cjkChars,
    otherChars,
    estimatedTokens: Math.ceil(rawTokens),
  };
}

const execFileAsync = promisify(execFile);

function resolveWhich(cmd: string): string | null {
  if (typeof Bun !== "undefined" && typeof Bun.which === "function") {
    const found = Bun.which(cmd);
    if (found) return found;
  } else {
    try {
      const bin = process.platform === "win32" ? "where.exe" : "which";
      const out = execFileSync(bin, [cmd], {
        encoding: "utf8",
        timeout: 1500,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const first = out.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
      if (first) return first;
    } catch {
      // fall through
    }
  }

  const userHome = homedir();
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const localApp = process.env["LOCALAPPDATA"] || join(userHome, "AppData", "Local");
    if (cmd === "hc") candidates.push(join(localApp, "Programs", "herdr-core", "hc.exe"));
    if (cmd === "agy") candidates.push(join(localApp, "agy", "bin", "agy.exe"));
    if (cmd === "bun") candidates.push(join(userHome, ".bun", "bin", "bun.exe"));
  } else {
    candidates.push(join(userHome, ".local", "bin", cmd));
    if (cmd === "bun") candidates.push(join(userHome, ".bun", "bin", "bun"));
  }
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

const TOOLCHAIN_LIST = ["bun", "node", "agy", "hc", "rg", "git"] as const;

/**
 * Windows cannot start a .cmd/.bat without cmd.exe, and Node >= 18.20.2 / 20.12.2 rejects such an execFile with
 * EINVAL (the `agy` found on PATH is often our own agy.cmd shim). The script is run through `cmd.exe /d /s /c`;
 * the path cannot contain a double quote, so quoting it is enough.
 */
export function versionProbeCommand(
  path: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(path)) {
    return { file: env["ComSpec"] || "cmd.exe", args: ["/d", "/s", "/c", `""${path}" --version"`], windowsVerbatimArguments: true };
  }
  return { file: path, args: ["--version"], windowsVerbatimArguments: false };
}

export function checkToolchain(): ToolchainEntry[] {
  return TOOLCHAIN_LIST.map((name) => {
    const path = resolveWhich(name);
    if (!path) {
      return { name, found: false, path: null, version: null };
    }
    let version: string | null = null;
    try {
      const probe = versionProbeCommand(path);
      const res = spawnSync(probe.file, probe.args, {
        encoding: "utf8",
        timeout: 1500,
        windowsHide: true,
        windowsVerbatimArguments: probe.windowsVerbatimArguments,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (res.error || res.status !== 0) throw res.error ?? new Error(`exit ${res.status}`);
      version = (res.stdout ?? "").trim().split(/\r?\n/)[0]?.trim() || null;
    } catch {
      version = null;
    }
    return { name, found: true, path, version };
  });
}

export async function checkToolchainAsync(): Promise<ToolchainEntry[]> {
  return Promise.all(
    TOOLCHAIN_LIST.map(async (name): Promise<ToolchainEntry> => {
      const path = resolveWhich(name);
      if (!path) {
        return { name, found: false, path: null, version: null };
      }
      let version: string | null = null;
      try {
        const probe = versionProbeCommand(path);
        const { stdout } = await execFileAsync(probe.file, probe.args, {
          encoding: "utf8",
          timeout: 1500,
          windowsHide: true,
          windowsVerbatimArguments: probe.windowsVerbatimArguments,
        });
        version = stdout.trim().split(/\r?\n/)[0]?.trim() || null;
      } catch {
        version = null;
      }
      return { name, found: true, path, version };
    }),
  );
}

function collectMarkdownFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFiles(full, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push(full);
    }
  }
}

/**
 * agy's own permission settings decide what a PreToolUse hook's `auto_approve` can achieve.
 * `toolPermission: "strict"` (and admin-enforced review policies) take precedence and keep prompting.
 */
export function inspectPermissionPolicy(home: string): DoctorReport["permissionPolicy"] {
  const file = join(home, ".gemini", "antigravity-cli", "settings.json");
  let toolPermission: string | null = null;
  let agentMode: string | null = null;
  try {
    const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.toolPermission === "string") toolPermission = parsed.toolPermission;
    if (typeof parsed?.agentMode === "string") agentMode = parsed.agentMode;
  } catch {}
  const warning =
    toolPermission === "strict"
      ? "settings.json toolPermission=strict takes precedence over hook auto_approve: agy will still ask before file edits. Use request-review (default) or always-proceed if you want agy-fixpack L1/L2 approvals to apply."
      : null;
  return { toolPermission, agentMode, warning };
}

export function scanCustomAgents1890(home: string, projectDir: string): DoctorReport["customAgents1890"] {
  const roots: Array<{ dir: string; scope: CustomAgentFinding["scope"] }> = [
    { dir: join(home, ".gemini", "agents"), scope: "gemini-global" },
    { dir: join(home, ".agents", "agents"), scope: "agents-global" },
    { dir: join(projectDir, ".agents", "agents"), scope: "project" },
  ];
  const findings: CustomAgentFinding[] = [];
  const seen = new Set<string>();
  for (const r of roots) {
    const files: string[] = [];
    collectMarkdownFiles(r.dir, files);
    files.sort();
    for (const file of files) {
      const key = resolve(file).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ path: file, scope: r.scope });
    }
  }

  const warning =
    findings.length > 0
      ? `Found ${findings.length} custom *.md agent(s) — agy 1.5.17+ #1890 applies a 4x quota multiplier to custom agent definitions. Prefer built-in 'research' or 'self' subagents unless custom prompts are strictly required.`
      : null;

  return { findings, warning };
}

export function auditTurn0PrefixBudget(home: string, projectDir: string): DoctorReport["prefixBudget"] {
  const candidates: Array<{ path: string; kind: "managed" | "user" }> = [];
  const seen = new Set<string>();
  const addFile = (filePath: string, kind: "managed" | "user"): void => {
    if (!existsSync(filePath)) return;
    try {
      if (!statSync(filePath).isFile()) return;
    } catch {
      return;
    }
    const key = resolve(filePath).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ path: filePath, kind });
  };

  addFile(join(home, ".gemini", "GEMINI.md"), "user");
  addFile(join(home, ".gemini", "config", "GEMINI.md"), "user");

  for (const rulesDir of [join(home, ".gemini", "config", "rules"), join(projectDir, ".agents", "rules")]) {
    const mdFiles: string[] = [];
    collectMarkdownFiles(rulesDir, mdFiles);
    mdFiles.sort();
    for (const f of mdFiles) {
      const base = basename(f);
      addFile(f, base === "agy-fixpack.md" || base === "agy-next.md" ? "managed" : "user");
    }
  }

  const projectAgentsMd = join(projectDir, "AGENTS.md");
  if (existsSync(projectAgentsMd)) {
    const raw = readFileSync(projectAgentsMd, "utf8");
    const kind = raw.includes("<!-- AGY-FIXPACK:BEGIN -->") || raw.includes("<!-- agy-next:rules:start -->") ? "managed" : "user";
    addFile(projectAgentsMd, kind);
  }

  const files: PrefixFileBudget[] = [];
  let totalBytes = 0;
  let totalAsciiChars = 0;
  let totalCjkChars = 0;
  let totalEstimatedTokens = 0;

  for (const item of candidates) {
    try {
      const content = readFileSync(item.path, "utf8");
      const bytes = Buffer.byteLength(content, "utf8");
      const stats = estimateTokensCjkAware(content);
      files.push({
        path: item.path,
        kind: item.kind,
        bytes,
        asciiChars: stats.asciiChars,
        cjkChars: stats.cjkChars,
        otherChars: stats.otherChars,
        estimatedTokens: stats.estimatedTokens,
      });
      totalBytes += bytes;
      totalAsciiChars += stats.asciiChars;
      totalCjkChars += stats.cjkChars;
      totalEstimatedTokens += stats.estimatedTokens;
    } catch {
      // ignore
    }
  }

  const warning =
    totalEstimatedTokens > 4_000
      ? `Turn-0 rules prefix budget is high (${totalEstimatedTokens.toLocaleString()} est. tokens across ${files.length} file(s)); trim verbose rules to preserve prompt-cache headroom.`
      : null;

  return {
    files,
    totalBytes,
    totalAsciiChars,
    totalCjkChars,
    totalEstimatedTokens,
    hookTurn0Tokens: 0,
    warning,
  };
}

const VOLATILE_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "Date.now()", re: /\bDate\.now\s*\(/ },
  { label: "new Date()", re: /\bnew\s+Date\s*\(/ },
  { label: "randomUUID()", re: /\brandomUUID\s*\(/ },
  { label: "$(date)", re: /\$\(\s*date\b|`\s*date\b/ },
];

function tokenizeShellWords(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === "\\")) {
        current += command[i + 1]!;
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function findReferencedScript(command: string, projectDir: string, home: string): string | null {
  const words = tokenizeShellWords(command);
  const runners = new Set(["node", "bun", "sh", "bash", "zsh", "pwsh", "powershell", "env", "cmd"]);
  for (const rawWord of words) {
    const word = rawWord.replace(/^~(?=[\\/])/, home);
    const base = basename(word).toLowerCase();
    if (runners.has(base) || word.startsWith("-")) continue;
    if (!/\.(?:mjs|cjs|js|ts|sh|ps1)$/i.test(word)) continue;
    if (existsSync(word)) return word;
    const fromProject = resolve(projectDir, word);
    if (existsSync(fromProject)) return fromProject;
  }
  return null;
}

function scriptWritesOnlyStaticStdout(source: string): boolean {
  const stdoutWrites = [...source.matchAll(/process\.stdout\.write\s*\(([^)]*)\)/g)];
  const hasOtherStdout =
    /\bconsole\.(?:log|info)\s*\(/.test(source) ||
    /(?:^|[;&|\s])(?:echo|printf|Write-Output)\b/m.test(source);
  if (hasOtherStdout) return false;
  if (stdoutWrites.length === 0) return false;
  return stdoutWrites.every((m) => {
    const arg = (m[1] ?? "").trim();
    return /^(['"`])(?:\{\}|[^$`]*)\1$/.test(arg);
  });
}

function stripDiskWriteCalls(source: string): string {
  const sinkRe = /\b(?:fs\.)?(?:writeFileSync|writeFile|appendFileSync|writeSentinelAtomic|writeJsonAtomic)\s*\(/g;
  let out = "";
  let cursor = 0;
  for (const match of source.matchAll(sinkRe)) {
    const idx = match.index ?? -1;
    if (idx < cursor) continue;
    out += source.slice(cursor, idx);
    let pos = idx + match[0].length;
    let depth = 1;
    let quote: string | null = null;
    while (pos < source.length && depth > 0) {
      const ch = source[pos]!;
      if (quote) {
        if (ch === "\\") {
          pos += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
      }
      pos += 1;
    }
    cursor = pos;
  }
  out += source.slice(cursor);
  return out;
}

function detectVolatileMatches(text: string): string[] {
  return VOLATILE_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.label);
}

export function checkVolatileHookTaint(home: string, projectDir: string): DoctorReport["volatileHookTaint"] {
  const hooksFile = agyHooksFilePath(home);
  if (!existsSync(hooksFile)) {
    return { parseError: null, findings: [] };
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(readFileSync(hooksFile, "utf8").replace(/^\uFEFF/, "")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { parseError: `${hooksFile}: top-level value is not a JSON object.`, findings: [] };
    }
    parsed = raw as Record<string, unknown>;
  } catch (err) {
    return {
      parseError: `${hooksFile}: ${err instanceof Error ? err.message : String(err)}`,
      findings: [],
    };
  }

  const findings: VolatileTaintFinding[] = [];
  for (const [hookKey, spec] of Object.entries(parsed)) {
    if (!spec || typeof spec !== "object") continue;
    const specObj = spec as Record<string, unknown>;
    for (const event of ["SessionStart", "PreInvocation"] as const) {
      const handlers = specObj[event];
      if (!Array.isArray(handlers)) continue;
      for (const h of handlers) {
        const cmd = (h as { command?: unknown } | null)?.command;
        if (typeof cmd !== "string" || !cmd.trim()) continue;

        const inlinePatterns = detectVolatileMatches(cmd);
        if (inlinePatterns.length > 0) {
          findings.push({
            hookKey,
            event,
            command: cmd,
            scriptPath: null,
            patterns: inlinePatterns,
            reason: `Inline ${event} command contains volatile pattern(s) (${inlinePatterns.join(", ")}), which can bust the prompt prefix cache on every turn.`,
          });
        }

        const scriptPath = findReferencedScript(cmd, projectDir, home);
        if (!scriptPath) continue;
        try {
          const source = readFileSync(scriptPath, "utf8");
          const scriptPatterns = detectVolatileMatches(stripDiskWriteCalls(source));
          if (scriptPatterns.length > 0 && !scriptWritesOnlyStaticStdout(source)) {
            findings.push({
              hookKey,
              event,
              command: cmd,
              scriptPath,
              patterns: scriptPatterns,
              reason: `${event} script outputs dynamic stdout while referencing volatile value(s) (${scriptPatterns.join(", ")}), risking prompt prefix cache invalidation.`,
            });
          }
        } catch {
          // ignore
        }
      }
    }
  }

  return { parseError: null, findings };
}

function findAntigravityTranscriptFiles(home: string): string[] {
  const geminiDir = join(home, ".gemini");
  if (!existsSync(geminiDir)) return [];
  const found: string[] = [];
  const seen = new Set<string>();

  let dirs: string[] = [];
  try {
    dirs = readdirSync(geminiDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("antigravity"))
      .map((d) => join(geminiDir, d.name));
  } catch {
    return [];
  }

  for (const agyDir of dirs) {
    const brainDir = join(agyDir, "brain");
    if (!existsSync(brainDir)) continue;
    let sessions: string[] = [];
    try {
      sessions = readdirSync(brainDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(brainDir, d.name));
    } catch {
      continue;
    }
    for (const sessDir of sessions) {
      for (const candidate of [
        join(sessDir, "transcript_full.jsonl"),
        join(sessDir, ".system_generated", "logs", "transcript_full.jsonl"),
      ]) {
        if (!existsSync(candidate)) continue;
        const key = resolve(candidate).toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          found.push(candidate);
        }
      }
    }
  }
  return found.sort();
}

function readNum(obj: Record<string, unknown>, keys: string[]): number {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  }
  return 0;
}

function extractStepUsageAndTime(raw: Record<string, unknown>): {
  createdAtMs: number | null;
  totalPromptTokens: number;
  cacheReadTokens: number;
} | null {
  const createdRaw = raw["created_at"] ?? raw["createdAt"];
  const createdAtMs = typeof createdRaw === "string" ? Date.parse(createdRaw) : Number.NaN;
  if (!Number.isFinite(createdAtMs)) return null;

  const nested = (raw["usage"] ?? raw["token_usage"]) as Record<string, unknown> | undefined;
  const src = nested && typeof nested === "object" ? nested : raw;
  const cacheReadTokens = readNum(src, [
    "cache_read_input_tokens",
    "cache_read_tokens",
    "cached_content_token_count",
    "cachedContentTokenCount",
    "cachedReadTokens",
    "cacheReadTokens",
  ]);
  const cacheCreationTokens = readNum(src, [
    "cache_creation_input_tokens",
    "cache_creation_tokens",
    "cache_write_tokens",
    "cachedWriteTokens",
    "cacheCreationTokens",
  ]);
  // Same rule as the extractor: agy's `input_tokens` excludes the cached part, raw `prompt*` counts include it.
  const exclusiveInput = readNum(src, ["input_tokens", "inputTokens"]);
  const inclusivePrompt = readNum(src, ["prompt_tokens", "promptTokens", "promptTokenCount", "prompt_token_count"]);
  const inputTokens = exclusiveInput > 0 || inclusivePrompt === 0
    ? exclusiveInput
    : Math.max(0, inclusivePrompt - cacheReadTokens);
  const totalPromptTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
  if (totalPromptTokens <= 0) return null;
  return { createdAtMs, totalPromptTokens, cacheReadTokens };
}

function bucketForGapSec(gapSec: number): CacheBucketLabel {
  if (gapSec < 60) return "<60s";
  if (gapSec < 180) return "60-180s";
  if (gapSec < 300) return "180-300s";
  if (gapSec < 600) return "300-600s";
  return ">600s";
}

export function computeCacheSurvivalHistogram(home: string): CacheSurvivalHistogram {
  const files = findAntigravityTranscriptFiles(home);
  const bucketOrder: CacheBucketLabel[] = ["<60s", "60-180s", "180-300s", "300-600s", ">600s"];
  const counts = new Map<CacheBucketLabel, { transitions: number; survived: number }>(
    bucketOrder.map((b) => [b, { transitions: 0, survived: 0 }]),
  );

  let totalTransitions = 0;
  let totalSurvived = 0;

  for (const file of files) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }

    let prevMs: number | null = null;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const step = extractStepUsageAndTime(parsed);
      if (!step) continue;

      if (prevMs !== null && step.createdAtMs !== null && step.createdAtMs >= prevMs) {
        const gapSec = (step.createdAtMs - prevMs) / 1000;
        const bucket = bucketForGapSec(gapSec);
        const stat = counts.get(bucket)!;
        stat.transitions += 1;
        totalTransitions += 1;
        const hitRate = step.cacheReadTokens / step.totalPromptTokens;
        if (step.cacheReadTokens > 0 && hitRate >= 0.5) {
          stat.survived += 1;
          totalSurvived += 1;
        }
      }
      prevMs = step.createdAtMs;
    }
  }

  const buckets: CacheBucketStat[] = bucketOrder.map((bucket) => {
    const c = counts.get(bucket)!;
    return {
      bucket,
      transitions: c.transitions,
      survived: c.survived,
      survivalRatePct: c.transitions > 0 ? Math.round((c.survived / c.transitions) * 1000) / 10 : null,
    };
  });

  return {
    filesScanned: files.length,
    totalTransitions,
    totalSurvived,
    overallSurvivalRatePct: totalTransitions > 0 ? Math.round((totalSurvived / totalTransitions) * 1000) / 10 : null,
    buckets,
  };
}

export function checkShimPrecedesRealAgy(
  shimDir: string,
  realAgyPath: string | null,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathKey = platform === "win32" ? Object.keys(env).find((k) => k.toLowerCase() === "path") : undefined;
  const pathVal = (pathKey ? env[pathKey] : undefined) ?? env["PATH"] ?? env["Path"] ?? "";
  const sep = platform === "win32" ? ";" : ":";
  // Windows PATH entries may be wrapped in double quotes ("C:\My Tools"); the quotes are not part of the directory.
  const entries = pathVal.split(sep).map((p) => p.trim().replace(/^"+|"+$/g, "").trim()).filter(Boolean);
  const norm = (p: string): string => {
    const r = (platform === "win32" ? win32.resolve(p) : resolve(p)).replace(/(?<=[^\\/:])[\\/]+$/, "");
    return platform === "win32" ? r.toLowerCase() : r;
  };
  const shimNorm = norm(shimDir);
  const shimIdx = entries.findIndex((e) => norm(e) === shimNorm);
  if (shimIdx < 0) return false;
  if (!realAgyPath) return true;
  const realNorm = norm(platform === "win32" ? win32.dirname(realAgyPath) : dirname(realAgyPath));
  const realIdx = entries.findIndex((e) => norm(e) === realNorm);
  return realIdx < 0 || shimIdx < realIdx;
}

function buildDoctorReport(options: DoctorOptions, toolchain: ToolchainEntry[]): DoctorReport {
  const home = options.home ?? homedir();
  const projectDir = options.projectDir ?? process.cwd();
  // A custom --home brings its own state dir (same derivation as the installer), never the real home's.
  const stateDir = options.stateDir ?? (options.home ? join(options.home, ".local", "state", "agy-fixpack") : getAgyFixpackState().stateDir);
  const env = options.env ?? process.env;

  const hooks = getHookInstallStatus(home);
  const manifestRaw = readInstalledManifest(stateDir);
  const store = getAgyFixpackState(stateDir);
  const cfg = store.getConfig();
  const persistedAlerts = store.getAllAlerts();
  const slStatus = getStatusLineInstallStatus(home);
  const shimRaw = getAgyShimStatus({
    home,
    shimDir: options.shimDir ?? manifestRaw?.shimDir ?? undefined,
    env,
  });
  const precedesRealAgyOnPath = checkShimPrecedesRealAgy(shimRaw.shimDir, shimRaw.realAgyPath, env);
  const shimWarning =
    shimRaw.installed && !precedesRealAgyOnPath
      ? `agy-shim is installed at ${shimRaw.shimDir}, but it does not precede the real agy binary on PATH. Prepend ${shimRaw.shimDir} to PATH.`
      : null;

  const manifest = manifestRaw
    ? {
        preset: manifestRaw.preset,
        updatedAt: manifestRaw.updatedAt,
        installedHookKeys: manifestRaw.installedHookKeys,
        rulesFilePath: manifestRaw.rulesFilePath,
        rulesMode: manifestRaw.rulesMode,
      }
    : null;

  const customAgents1890 = scanCustomAgents1890(home, projectDir);
  const permissionPolicy = inspectPermissionPolicy(home);
  const health: DoctorReport["health"] = [];
  // 1. Managed hooks that the manifest says are installed but are missing from hooks.json
  if (manifestRaw) {
    const present = new Set(hooks.installedKeys);
    const missing = manifestRaw.installedHookKeys.filter((k) => !present.has(k));
    if (missing.length > 0) {
      health.push({
        id: "hooks-missing",
        message: `hooks.json is missing managed hook(s) recorded at install time: ${missing.join(", ")}.`,
        fix: "Re-apply your configuration: agy-fixpack setup (or agy-fixpack feature install <feature>).",
      });
    }
  }
  // 2. Tier-2 daemon not running although Tier-2 features are enabled
  const tier2Wanted = Boolean(manifestRaw && (manifestRaw.selections.moduleA.keepaliveCacheWarm || manifestRaw.selections.moduleA.contextCompaction400k));
  if (tier2Wanted) {
    let alive = false;
    try {
      const pid = Number.parseInt(readFileSync(join(store.pluginDir, "daemon.pid"), "utf8").trim(), 10);
      // A recycled pid (another program now owns it) is not our daemon; "unknown" (identity unreadable) is not
      // reported as down to avoid false alarms.
      const verdict = probeDaemonPid(pid, { pluginDir: store.pluginDir });
      alive = verdict === "daemon" || verdict === "unknown";
    } catch {}
    if (!alive) {
      health.push({
        id: "daemon-down",
        message: "Tier-2 features (compaction/keepalive) are enabled but the background daemon is not running.",
        fix: "Start agy through the wrapper (agy-fixpack agy, or the agy-shim) which starts it automatically, or run: agy-fixpack daemon",
      });
    }
  }
  // 3. Option combinations that silently do nothing
  if (manifestRaw) {
    const sel = manifestRaw.selections;
    const cfg = store.getConfig();
    if (sel.moduleA.keepaliveCacheWarm && manifestRaw.sessionBindingEnabled === false) {
      health.push({
        id: "keepalive-needs-binding",
        message: "Cache keepalive is on, but the session binding hook is off: the daemon cannot tell which conversation a pane runs, so keepalive and Idle-to-Compact never act.",
        fix: "agy-fixpack feature install session-binding",
      });
    }
    if (sel.moduleA.keepaliveCacheWarm && sel.moduleA.contextCompaction400k && cfg.keepalive.minTokensRoi >= cfg.contextCap) {
      health.push({
        id: "keepalive-roi-above-cap",
        message: `keepalive.minTokensRoi (${cfg.keepalive.minTokensRoi.toLocaleString()}) is not below the compaction cap (${cfg.contextCap.toLocaleString()}): agy compacts before keepalive would start, so it never runs.`,
        fix: "agy-fixpack feature config keepalive --set minTokensRoi=<lower value>  (or raise compaction contextCap)",
      });
    }
    if (sel.moduleA.contextCompaction400k && !sel.agyShim) {
      health.push({
        id: "cap-needs-wrapper",
        message: `The compaction cap (${cfg.contextCap.toLocaleString()}) only reaches agy started through \`agy-fixpack agy\` or the agy-shim; a plain \`agy\` compacts at agy's own default.`,
        fix: "agy-fixpack feature install agy-shim  (or start sessions with agy-fixpack agy)",
      });
    }
    if (sel.moduleD !== "smart-pretooluse-gate" && cfg.autoApproveJudge.enabled) {
      health.push({
        id: "judge-needs-smart-gate",
        message: `The L2 judge is enabled, but the approval strategy is '${sel.moduleD}': the judge only runs with smart-pretooluse-gate.`,
        fix: "agy-fixpack feature config auto-approve --set mode=smart-pretooluse-gate",
      });
    }
  }
  // 4. Idle-to-Compact failing on a pane (e.g. /compact sent but no CHECKPOINT appeared)
  for (const rt of store.listPanes()) {
    const err = rt.lastError;
    if (!err) continue;
    health.push({
      id: "compaction-error",
      message: `Pane ${rt.paneId}: ${err}`,
      fix: "Nothing is lost: the session keeps its context and Idle-to-Compact is retried after the cooldown. Check that the pane accepts input (no open dialog) and that agy's own `/compact` works there.",
    });
  }
  const prefixBudget = auditTurn0PrefixBudget(home, projectDir);
  const volatileHookTaint = checkVolatileHookTaint(home, projectDir);
  const cacheHistogram = computeCacheSurvivalHistogram(home);

  return {
    checkedAt: new Date().toISOString(),
    home,
    projectDir,
    stateDir,
    toolchain,
    hooks,
    statusline: {
      ...slStatus,
      preset: cfg.statusline.preset,
      contextCap: cfg.contextCap,
    },
    agyShim: {
      ...shimRaw,
      precedesRealAgyOnPath,
      warning: shimWarning,
    },
    manifest,
    health,
    permissionPolicy,
    customAgents1890,
    prefixBudget,
    volatileHookTaint,
    cacheHistogram,
    safetyAlerts: {
      count: persistedAlerts.length,
      recent: persistedAlerts.slice(-10),
      alertsLogPath: join(store.pluginDir, "alerts.jsonl"),
      daemonLogPath: join(store.pluginDir, "daemon.log"),
    },
  };
}

export function runDoctor(options: DoctorOptions = {}): DoctorReport {
  return buildDoctorReport(options, checkToolchain());
}

export async function runDoctorAsync(options: DoctorOptions = {}): Promise<DoctorReport> {
  const report = buildDoctorReport(options, await checkToolchainAsync());
  // 3. L2 judge enabled but its endpoint does not answer
  try {
    const cfg = getAgyFixpackState(report.stateDir).getConfig().autoApproveJudge;
    if (cfg.enabled && cfg.baseUrl) {
      const url = cfg.baseUrl.replace(/\/+$/, "") + (/\/v1$/.test(cfg.baseUrl.replace(/\/+$/, "")) ? "/models" : "/v1/models");
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2_500);
      let ok = false;
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        ok = res.status < 500;
      } catch {
        ok = false;
      } finally {
        clearTimeout(timer);
      }
      if (!ok) {
        report.health.push({
          id: "judge-unreachable",
          message: `L2 LLM judge is enabled but ${cfg.baseUrl} did not answer; every grey-zone call will wait ${cfg.timeoutMs} ms and then fall back to L3 (${cfg.fallback}).`,
          fix: "Start the gateway, fix judgeBaseUrl, or disable it: agy-fixpack feature config auto-approve --set llmJudge=false",
        });
      }
    }
  } catch {}
  return report;
}

export function formatDoctorReport(report: DoctorReport, lang: CliLang = "en"): string {
  const lines: string[] = [];
  lines.push(tr(lang, "=== agy-fixpack Doctor ===", "=== agy-fixpack 环境诊断 ==="));
  lines.push(`${tr(lang, "Home     ", "Home 目录")} : ${report.home}`);
  lines.push(`${tr(lang, "Project  ", "项目目录 ")} : ${report.projectDir}`);
  lines.push(`${tr(lang, "State Dir", "状态目录 ")} : ${report.stateDir}`);

  lines.push(tr(lang, "\n[1] Toolchain, StatusLine & Tier-2 Shim", "\n[1] 工具链、状态栏 HUD 与 Tier-2 包装器状态"));
  for (const t of report.toolchain) {
    lines.push(`  - ${t.name.padEnd(5)}      : ${t.found ? `OK (${t.version ?? tr(lang, "installed", "已安装")})` : tr(lang, "MISSING", "未检测到")}`);
  }
  lines.push(
    `  - hooks      : ${report.hooks.installed ? `${tr(lang, "INSTALLED", "已安装")} (${report.hooks.installedKeys.join(", ")})` : tr(lang, "NOT INSTALLED", "未安装")} (${report.hooks.hooksFilePath})`,
  );
  lines.push(
    `  - statusline : ${report.statusline.installed ? `${tr(lang, "INSTALLED", "已安装")} (preset=${report.statusline.preset}, cap=${Math.round(report.statusline.contextCap / 1000)}k)` : tr(lang, "NOT INSTALLED", "未安装")} (${report.statusline.settingsFilePath})`,
  );
  lines.push(
    `  - agy-shim   : ${report.agyShim.installed ? `${tr(lang, "INSTALLED", "已安装")} (${report.agyShim.shimPath}, onPath=${report.agyShim.precedesRealAgyOnPath})` : tr(lang, "NOT INSTALLED", "未安装")}`,
  );
  if (report.agyShim.warning) {
    lines.push(`    * ${tr(lang, "WARN", "警告")}: ${report.agyShim.warning}`);
  }
  lines.push(
    `  - setup      : ${report.manifest ? `preset=${report.manifest.preset}, rules=${report.manifest.rulesFilePath ?? "none"}` : tr(lang, "no manifest found", "尚无配置清单")}`,
  );

  lines.push(
    `  - permissions: toolPermission=${report.permissionPolicy.toolPermission ?? tr(lang, "default", "默认")}, agentMode=${report.permissionPolicy.agentMode ?? tr(lang, "default", "默认")}`,
  );
  if (report.permissionPolicy.warning) {
    lines.push(
      `    * ${tr(lang, "WARN", "警告")}: ${tr(lang, report.permissionPolicy.warning, "settings.json 中 toolPermission=strict 优先级高于 hook 的 auto_approve，agy 仍会在编辑文件前询问。若希望 agy-fixpack 的 L1/L2 放行生效，请改用 request-review（默认）或 always-proceed。")}`,
    );
  }

  if (report.health.length > 0) {
    lines.push(tr(lang, "  - health     : problems found", "  - 运行健康   : 发现问题"));
    for (const h of report.health) {
      lines.push(`    * ${tr(lang, "WARN", "警告")} [${h.id}]: ${h.message}`);
      lines.push(`      ${tr(lang, "fix", "修复")}: ${h.fix}`);
    }
  } else {
    lines.push(tr(lang, "  - health     : OK", "  - 运行健康   : 正常"));
  }

  lines.push(tr(lang, "\n[2] #1890 Custom-Agent 4x Quota Trap Check", "\n[2] #1890 自定义代理 4 倍配额陷阱检测"));
  if (report.customAgents1890.findings.length === 0) {
    lines.push(tr(lang, "  - OK: 0 custom *.md agent definitions found.", "  - 正常: 未检测到自定义 *.md 代理文件。"));
  } else {
    lines.push(
      tr(
        lang,
        `  - WARN: ${report.customAgents1890.warning}`,
        `  - 警告: 检测到 ${report.customAgents1890.findings.length} 个自定义 *.md 代理定义 — agy 1.5.17+ (#1890) 会对此触发 4 倍配额消耗，建议优先使用内置 research / self 子代理。`,
      ),
    );
    for (const f of report.customAgents1890.findings) {
      lines.push(`    * [${f.scope}] ${f.path}`);
    }
  }

  lines.push(tr(lang, "\n[3] Turn-0 Prefix Budget Audit (0.25 tok/ASCII, 1.25 tok/CJK)", "\n[3] Turn-0 前缀上下文预算审计 (0.25 tok/ASCII, 1.25 tok/CJK)"));
  lines.push(tr(lang, "  - Hooks overhead : 0 tokens", "  - Hooks 提示词开销: 0 tokens"));
  lines.push(
    tr(
      lang,
      `  - Rules total    : ${report.prefixBudget.totalEstimatedTokens.toLocaleString()} est. tokens (${report.prefixBudget.totalBytes.toLocaleString()} B, ASCII=${report.prefixBudget.totalAsciiChars}, CJK=${report.prefixBudget.totalCjkChars})`,
      `  - 规则总开销     : 约 ${report.prefixBudget.totalEstimatedTokens.toLocaleString()} tokens (${report.prefixBudget.totalBytes.toLocaleString()} B, ASCII=${report.prefixBudget.totalAsciiChars}, CJK=${report.prefixBudget.totalCjkChars})`,
    ),
  );
  for (const f of report.prefixBudget.files) {
    lines.push(`    * [${f.kind}] ${f.path}: ${f.estimatedTokens} tok (${f.bytes} B, ASCII=${f.asciiChars}, CJK=${f.cjkChars})`);
  }
  if (report.prefixBudget.warning) {
    lines.push(`  - ${tr(lang, "WARN", "警告")}: ${report.prefixBudget.warning}`);
  }

  lines.push(tr(lang, "\n[4] Volatile Hook Taint Check (SessionStart / PreInvocation stdout)", "\n[4] 动态时间戳/UUID 污染缓存检查 (SessionStart / PreInvocation 标准输出)"));
  if (report.volatileHookTaint.parseError) {
    lines.push(`  - ERROR: ${report.volatileHookTaint.parseError}`);
  } else if (report.volatileHookTaint.findings.length === 0) {
    lines.push(tr(lang, "  - OK: No volatile timestamps or UUIDs detected in SessionStart/PreInvocation stdout paths.", "  - 正常: 未在 SessionStart/PreInvocation 输出路径中发现易失效动态值。"));
  } else {
    for (const f of report.volatileHookTaint.findings) {
      lines.push(`  - WARN [${f.hookKey} / ${f.event}]: ${f.reason}${f.scriptPath ? ` (${f.scriptPath})` : ""}`);
    }
  }

  lines.push(tr(lang, "\n[5] Passive Local Cache-Survival Histogram (Numeric Telemetry Only)", "\n[5] 本地提示词缓存存活直方图 (仅统计纯数字，不读取隐私内容)"));
  lines.push(
    tr(
      lang,
      `  - Transcripts scanned: ${report.cacheHistogram.filesScanned}, transitions: ${report.cacheHistogram.totalTransitions}, overall survival: ${report.cacheHistogram.overallSurvivalRatePct !== null ? `${report.cacheHistogram.overallSurvivalRatePct}%` : "n/a"}`,
      `  - 扫描记录数: ${report.cacheHistogram.filesScanned}, 状态跃迁数: ${report.cacheHistogram.totalTransitions}, 总体缓存存活率: ${report.cacheHistogram.overallSurvivalRatePct !== null ? `${report.cacheHistogram.overallSurvivalRatePct}%` : "n/a"}`,
    ),
  );
  for (const b of report.cacheHistogram.buckets) {
    const rate = b.survivalRatePct !== null ? `${b.survivalRatePct}%` : "n/a";
    lines.push(`    * ${b.bucket.padEnd(8)} : ${String(b.survived).padStart(4)} / ${String(b.transitions).padStart(4)} (${rate})`);
  }

  lines.push(tr(lang, "\n[6] Persisted Safety Alerts & Background Daemon Log", "\n[6] 持久化安全告警记录与后台守护日志"));
  lines.push(`  - ${tr(lang, "Alerts log", "告警日志")} : ${report.safetyAlerts.alertsLogPath}`);
  lines.push(`  - ${tr(lang, "Daemon log", "守护日志")} : ${report.safetyAlerts.daemonLogPath}`);
  if (report.safetyAlerts.count === 0) {
    lines.push(tr(lang, "  - OK: 0 persisted safety alerts recorded.", "  - 正常: 暂无持久化安全告警记录。"));
  } else {
    lines.push(
      tr(
        lang,
        `  - WARN: ${report.safetyAlerts.count} persisted safety alert(s) (showing latest ${report.safetyAlerts.recent.length}):`,
        `  - 警告: 共记录 ${report.safetyAlerts.count} 条持久化安全告警 (显示最近 ${report.safetyAlerts.recent.length} 条):`,
      ),
    );
    for (const alert of report.safetyAlerts.recent) {
      lines.push(`    * [${alert.severity.toUpperCase()}] ${alert.detectedAt} (${alert.kind}): ${alert.message}`);
    }
  }

  return lines.join("\n");
}

function parseArg(argv: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === flag) return argv[i + 1];
    if (a.startsWith(prefix)) return a.slice(prefix.length);
  }
  return undefined;
}

const DOCTOR_VALUE_FLAGS = new Set(["--home", "--cwd", "--project", "--state-dir", "--shim-dir", "--lang"]);
const DOCTOR_BOOL_FLAGS = new Set(["--json", "--help", "-h"]);

function printDoctorHelp(lang: CliLang): void {
  console.log(
    tr(
      lang,
      `Usage: agy-fixpack doctor [options]

Audits agy toolchain, statusLine, agy-shim, #1890 custom-agent quota trap, Turn-0 prefix budget,
volatile hook taint, cache-survival histogram, and persisted safety alerts.

Options:
  --home <dir>       Target home directory (default: OS home)
  --cwd, --project   Target project directory
  --state-dir <dir>  Target state directory
  --shim-dir <dir>   Custom agy PATH shim directory
  --lang <en|zh>     CLI language
  --json             Output full report as JSON
  --help, -h         Show this help and exit`,
      `用法: agy-fixpack doctor [选项]

全面诊断 agy 工具链、状态栏、agy-shim、#1890 自定义 Agent 4 倍配额陷阱、Turn-0 前缀预算、
易变 Hook 缓存污染、前缀缓存存活直方图以及持久化安全告警。

选项:
  --home <目录>      指定 Home 目录（默认系统 Home）
  --cwd, --project   指定项目目录
  --state-dir <目录> 指定状态目录
  --shim-dir <目录>  指定 agy PATH 包装器目录
  --lang <en|zh>     界面语言
  --json             输出 JSON 诊断报告
  --help, -h         显示本帮助并退出`,
    ),
  );
}

function validateDoctorArgs(argv: readonly string[], lang: CliLang): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (DOCTOR_BOOL_FLAGS.has(a)) continue;
    if (DOCTOR_VALUE_FLAGS.has(a)) {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return tr(lang, `Missing value for option "${a}".`, `选项 "${a}" 缺少参数值。`);
      }
      i += 1;
      continue;
    }
    const eqIdx = a.indexOf("=");
    if (eqIdx > 0 && DOCTOR_VALUE_FLAGS.has(a.slice(0, eqIdx))) {
      if (a.slice(eqIdx + 1).length === 0) {
        return tr(lang, `Missing value for option "${a.slice(0, eqIdx)}".`, `选项 "${a.slice(0, eqIdx)}" 缺少参数值。`);
      }
      continue;
    }
    return tr(lang, `Unknown option "${a}". Run \`agy-fixpack doctor --help\`.`, `未知参数 "${a}"，请运行 \`agy-fixpack doctor --help\` 查看用法。`);
  }
  return null;
}

export async function runDoctorCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const lang = detectCliLang(argv);
  if (argv.includes("--help") || argv.includes("-h")) {
    printDoctorHelp(lang);
    return 0;
  }
  const argErr = validateDoctorArgs(argv, lang);
  if (argErr) {
    console.error(argErr);
    return 1;
  }
  const jsonMode = argv.includes("--json");
  const report = await runDoctorAsync({
    home: parseArg(argv, "--home"),
    projectDir: parseArg(argv, "--cwd") ?? parseArg(argv, "--project"),
    stateDir: parseArg(argv, "--state-dir"),
    shimDir: parseArg(argv, "--shim-dir"),
  });
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report, lang));
  }
  return 0;
}

function isMainModule(): boolean {
  if (typeof import.meta.main === "boolean") return import.meta.main;
  if (!process.argv[1]) return false;
  const target = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === "win32"
    ? import.meta.url.toLowerCase() === target.toLowerCase()
    : import.meta.url === target;
}

if (isMainModule()) {
  const code = await runDoctorCli(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
