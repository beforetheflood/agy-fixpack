import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import {
  isCompactSummarizeMarkerText,
  isKeepaliveMarkerText,
  type TokenTelemetry,
} from "../../shared/types.ts";

export interface AgyTranscriptStep {
  stepIndex: number;
  type: string;
  status: string;
  content: string;
  createdAt: string | null;
  model: string | null;
  error: string | null;
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
  } | null;
}

export interface SubagentHandle {
  conversationId: string;
  role: string;
  typeName: string;
  logPath: string | null;
  status: "running" | "replied" | "killed";
}

export interface L0HardState {
  recentCommands: Array<{ stepIndex: number; command: string; exitOrError: string | null }>;
  recentErrors: Array<{ stepIndex: number; snippet: string }>;
  modifiedFiles: string[];
  gitStatusSummary: string | null;
  gitDiffStat: string | null;
  backgroundWork: string[];
  subagents: SubagentHandle[];
  markdown: string;
}

export interface ExtractedCompactionBundle {
  telemetry: TokenTelemetry;
  l0: L0HardState;
  degradedTranscript: string;
  degradationLevel: 0 | 1 | 2 | 3 | 4;
  l2RawUserTail: string;
  l3Pointer: string;
  lastStepIndex: number;
}

export const TRANSCRIPT_LEVELS = [0, 1, 2, 3, 4] as const;
export const TRANSCRIPT_CLIP = 2_000;
const ERROR_LINE_RE = /(?:error|exception|failed|exit code [1-9]|traceback|panic|ERR!|TS\d{4})/i;
const TELEMETRY_TAIL_BYTES = 256 * 1024;
const TELEMETRY_TAIL_WINDOWS = [TELEMETRY_TAIL_BYTES, 1024 * 1024, 4 * 1024 * 1024] as const;
const MAX_TELEMETRY_CACHE = 32;

const telemetryCache = new Map<string, { sig: string; value: TokenTelemetry }>();

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x20000 && cp <= 0x2fa1f) ||
    (cp >= 0x30000 && cp <= 0x323af)
  );
}

/**
 * CJK-aware quarter-token estimator:
 * - ASCII (`<= 0x7F`): 0.25 tok/char (1 quarter-token)
 * - CJK ideographs / Kana / Hangul / fullwidth: 1.25 tok/char (5 quarter-tokens)
 * - Other non-ASCII UTF-8: 0.25 tok per UTF-8 byte (2–4 quarter-tokens)
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let quarterTokens = 0;
  for (let i = 0; i < text.length; i += 1) {
    const cp = text.codePointAt(i)!;
    if (cp > 0xffff) i += 1;
    if (cp <= 0x7f) {
      quarterTokens += 1;
    } else if (isCjkCodePoint(cp)) {
      quarterTokens += 5;
    } else if (cp <= 0x7ff) {
      quarterTokens += 2;
    } else if (cp <= 0xffff) {
      quarterTokens += 3;
    } else {
      quarterTokens += 4;
    }
  }
  return Math.ceil(quarterTokens / 4);
}

function extractUserEnvelope(text: string): string {
  if (!text.startsWith("<USER_REQUEST>")) return text;
  const end = text.lastIndexOf("</USER_REQUEST>");
  if (end < 0) return text;
  return text.slice("<USER_REQUEST>".length, end).trim();
}

export function isCompactSummarizeStepText(text: string): boolean {
  return isCompactSummarizeMarkerText(extractUserEnvelope(text));
}

export function isKeepaliveStepText(text: string): boolean {
  const clean = extractUserEnvelope(text);
  return isKeepaliveMarkerText(clean) || isCompactSummarizeMarkerText(clean);
}

/**
 * Computes a boolean mask of internal synthetic steps to omit from L0 and degraded transcripts:
 * - Any `[AGY_FIXPACK_COMPACT_SUMMARIZE:...]` / legacy `[AGY_NEXT_COMPACT_SUMMARIZE:...]` turn AND subsequent non-USER_INPUT steps.
 * - Any `[AGY_FIXPACK_KEEPALIVE:...]` / legacy `[AGY_NEXT_KEEPALIVE:...]` turn AND its immediate `OK`/`pong` PLANNER_RESPONSE.
 */
function buildSyntheticStepMask(steps: readonly AgyTranscriptStep[]): boolean[] {
  const mask = new Array<boolean>(steps.length).fill(false);
  let insideCompactSpan = false;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    if (step.type === "USER_INPUT") {
      if (isCompactSummarizeStepText(step.content)) {
        insideCompactSpan = true;
        mask[i] = true;
        continue;
      }
      insideCompactSpan = false;
      if (isKeepaliveStepText(step.content)) {
        mask[i] = true;
        const next = steps[i + 1];
        if (next && next.type === "PLANNER_RESPONSE" && next.toolCalls.length === 0) {
          const stripped = next.content.replace(/[`*_~]/g, "").trim();
          if (!stripped || /^(?:ok|pong)[.!]?$/i.test(stripped)) {
            mask[i + 1] = true;
          }
        }
      }
      continue;
    }
    if (insideCompactSpan) {
      mask[i] = true;
    }
  }
  return mask;
}

function clipHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.6);
  const tail = Math.max(0, maxChars - head - 48);
  return `${text.slice(0, head)}\n...[clipped ${text.length - maxChars} chars]...\n${tail > 0 ? text.slice(-tail) : ""}`;
}

function parseUsage(raw: Record<string, unknown>): AgyTranscriptStep["usage"] {
  const nested = (raw["usage"] ?? raw["token_usage"] ?? (raw["metrics"] as Record<string, unknown> | undefined)?.["usage"]) as
    | Record<string, unknown>
    | undefined;
  const candidate = nested && typeof nested === "object" ? nested : raw;

  const num = (keys: string[]): number => {
    for (const k of keys) {
      const val = candidate[k];
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
    }
    return 0;
  };

  const outputTokens = num(["output_tokens", "completion_tokens", "candidatesTokenCount", "outputTokens"]);
  const cacheReadTokens = num([
    "cache_read_input_tokens",
    "cache_read_tokens",
    "cached_content_token_count",
    "cachedContentTokenCount",
    "cachedReadTokens",
    "cacheReadTokens",
  ]);
  const cacheCreationTokens = num([
    "cache_creation_input_tokens",
    "cache_creation_tokens",
    "cache_write_tokens",
    "cachedWriteTokens",
    "cacheCreationTokens",
  ]);
  // `inputTokens` is normalised to the UNCACHED prompt part, so context = input + cacheRead + cacheCreation.
  // agy writes `input_tokens` already without the cached part (e.g. 2496 input + 8272 cache_read after a
  // 10329-token first turn); raw Gemini/OpenAI `prompt*` counts include the cached tokens and are reduced.
  const exclusiveInput = num(["input_tokens", "inputTokens"]);
  const inclusivePrompt = num(["prompt_tokens", "promptTokens", "promptTokenCount", "prompt_token_count"]);
  const inputTokens = exclusiveInput > 0 || inclusivePrompt === 0
    ? exclusiveInput
    : Math.max(0, inclusivePrompt - cacheReadTokens);

  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0) return null;
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens };
}

export function parseAgyTranscriptSteps(rawJsonl: string): AgyTranscriptStep[] {
  const byIndex = new Map<number, AgyTranscriptStep>();
  const order: number[] = [];

  for (const line of rawJsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const stepIndex = Number(parsed["step_index"]);
    const type = typeof parsed["type"] === "string" ? parsed["type"] : "";
    const status = typeof parsed["status"] === "string" ? parsed["status"] : "";
    if (!Number.isSafeInteger(stepIndex) || stepIndex < 0 || !type) continue;
    if (status && status !== "DONE") continue;

    while (order.length > 0 && order[order.length - 1]! >= stepIndex) {
      const popped = order.pop()!;
      byIndex.delete(popped);
    }

    const rawCalls = Array.isArray(parsed["tool_calls"]) ? parsed["tool_calls"] : [];
    const toolCalls: AgyTranscriptStep["toolCalls"] = [];
    for (const c of rawCalls) {
      if (!c || typeof c !== "object") continue;
      const obj = c as Record<string, unknown>;
      if (typeof obj["name"] !== "string") continue;
      const args = obj["args"] && typeof obj["args"] === "object" && !Array.isArray(obj["args"])
        ? (obj["args"] as Record<string, unknown>)
        : {};
      toolCalls.push({ name: obj["name"], args });
    }

    const step: AgyTranscriptStep = {
      stepIndex,
      type,
      status: status || "DONE",
      content: typeof parsed["content"] === "string" ? parsed["content"] : "",
      createdAt: typeof parsed["created_at"] === "string" ? parsed["created_at"] : null,
      model: typeof parsed["model"] === "string" ? parsed["model"] : null,
      error: typeof parsed["error"] === "string" && parsed["error"].trim() ? parsed["error"] : null,
      toolCalls,
      usage: parseUsage(parsed),
    };

    order.push(stepIndex);
    byIndex.set(stepIndex, step);
  }

  return order.map((idx) => byIndex.get(idx)!);
}

export function computeTokenTelemetry(steps: readonly AgyTranscriptStep[]): TokenTelemetry {
  let latestUsage: AgyTranscriptStep["usage"] = null;
  let latestModel: string | null = null;
  let lastPlannerCreatedAtMs: number | null = null;
  let lastStepIndex = -1;

  for (const step of steps) {
    if (step.stepIndex > lastStepIndex) lastStepIndex = step.stepIndex;
    if (step.type === "PLANNER_RESPONSE") {
      if (step.model && step.model.trim()) {
        latestModel = step.model.trim();
      }
      if (step.createdAt) {
        const parsedMs = Date.parse(step.createdAt);
        if (Number.isFinite(parsedMs)) {
          lastPlannerCreatedAtMs = parsedMs;
        }
      }
    }
    if (step.usage) {
      const promptTotal = step.usage.inputTokens + step.usage.cacheReadTokens + step.usage.cacheCreationTokens;
      if (promptTotal > 0) latestUsage = step.usage;
    }
  }

  if (latestUsage) {
    const promptTotal = latestUsage.inputTokens + latestUsage.cacheReadTokens + latestUsage.cacheCreationTokens;
    const cacheDenominator = promptTotal;
    const cacheHitRate = cacheDenominator > 0 ? Math.min(1, latestUsage.cacheReadTokens / cacheDenominator) : null;
    return {
      usedTokens: promptTotal,
      inputTokens: latestUsage.inputTokens,
      outputTokens: latestUsage.outputTokens,
      cacheReadTokens: latestUsage.cacheReadTokens,
      cacheCreationTokens: latestUsage.cacheCreationTokens,
      cacheHitRate,
      stepCount: steps.length,
      lastStepIndex,
      model: latestModel,
      lastPlannerCreatedAtMs,
      source: "usage",
      updatedAtMs: Date.now(),
    };
  }

  let estimated = 0;
  for (const s of steps) {
    if (s.type === "USER_INPUT" && isKeepaliveStepText(s.content)) continue;
    estimated += estimateTokens(s.content);
    if (s.toolCalls.length > 0) estimated += estimateTokens(JSON.stringify(s.toolCalls));
  }
  return {
    usedTokens: estimated,
    inputTokens: estimated,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheHitRate: null,
    stepCount: steps.length,
    lastStepIndex,
    model: latestModel,
    lastPlannerCreatedAtMs,
    source: "estimated",
    updatedAtMs: Date.now(),
  };
}

export function readBoundedTail(filePath: string, maxBytes: number): { text: string; fullFile: boolean; fileSize: number } {
  const fd = openSync(filePath, "r");
  try {
    const st = statSync(filePath);
    const size = st.size;
    if (size <= maxBytes) {
      const buf = Buffer.alloc(size);
      const bytesRead = size > 0 ? readSync(fd, buf, 0, size, 0) : 0;
      return { text: buf.subarray(0, bytesRead).toString("utf8"), fullFile: true, fileSize: size };
    }
    const start = size - maxBytes;
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, start);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    const firstNl = text.indexOf("\n");
    if (firstNl >= 0) text = text.slice(firstNl + 1);
    return { text, fullFile: false, fileSize: size };
  } finally {
    closeSync(fd);
  }
}

export function readTranscriptTelemetry(transcriptPath: string): TokenTelemetry | null {
  if (!existsSync(transcriptPath)) return null;
  try {
    const st = statSync(transcriptPath);
    const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    const cached = telemetryCache.get(transcriptPath);
    if (cached && cached.sig === sig) {
      return cached.value;
    }

    // A single huge tool output can push every usage-bearing PLANNER_RESPONSE out of a small tail, so the
    // window grows until a usage record is found (same idea as the headless cap hook).
    let telemetry: TokenTelemetry | null = null;
    let fullFile = false;
    let fileSize = 0;
    for (const windowBytes of TELEMETRY_TAIL_WINDOWS) {
      const tail = readBoundedTail(transcriptPath, windowBytes);
      fullFile = tail.fullFile;
      fileSize = tail.fileSize;
      telemetry = computeTokenTelemetry(parseAgyTranscriptSteps(tail.text));
      if (telemetry.source === "usage" || fullFile) break;
    }
    if (!telemetry) return null;

    if (telemetry.source === "estimated" && !fullFile && fileSize > TELEMETRY_TAIL_BYTES) {
      const scaled = Math.ceil(fileSize / 5);
      telemetry.usedTokens = Math.max(telemetry.usedTokens, scaled);
      telemetry.inputTokens = telemetry.usedTokens;
    }

    telemetryCache.delete(transcriptPath);
    telemetryCache.set(transcriptPath, { sig, value: telemetry });
    if (telemetryCache.size > MAX_TELEMETRY_CACHE) {
      telemetryCache.delete(telemetryCache.keys().next().value!);
    }
    return telemetry;
  } catch {
    return null;
  }
}

function runGitSafeSync(cwd: string | null | undefined, args: string[]): string | null {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

async function runGitSafeAsync(cwd: string | null | undefined, args: string[]): Promise<string | null> {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore", windowsHide: true });
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 2_500);
    try {
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return code === 0 && out.trim() ? out.trim() : null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

function parseSubagentResult(content: string): { conversationId: string; logPath: string | null } | null {
  const idMatch = /"conversationId"\s*:\s*"([^"]+)"/.exec(content);
  if (!idMatch?.[1]) return null;
  const logMatch = /"logAbsoluteUri"\s*:\s*"([^"]+)"/.exec(content);
  let logPath: string | null = logMatch?.[1] ?? null;
  if (logPath && logPath.startsWith("file:///")) {
    try {
      const decoded = decodeURIComponent(logPath.slice("file:///".length));
      logPath = /^[A-Za-z]:\//.test(decoded) ? decoded : `/${decoded}`;
    } catch {
      // keep raw URI
    }
  }
  return { conversationId: idMatch[1], logPath };
}

function buildL0FromStepsAndGit(
  steps: readonly AgyTranscriptStep[],
  gitStatusSummary: string | null,
  gitDiffStat: string | null,
): L0HardState {
  const recentCommands: L0HardState["recentCommands"] = [];
  const recentErrors: L0HardState["recentErrors"] = [];
  const modifiedSet = new Set<string>();
  const backgroundWork: string[] = [];
  const subagentMap = new Map<string, SubagentHandle>();

  const syntheticMask = buildSyntheticStepMask(steps);
  for (let i = 0; i < steps.length; i += 1) {
    if (syntheticMask[i]) continue;
    const step = steps[i]!;
    for (let callIdx = 0; callIdx < step.toolCalls.length; callIdx += 1) {
      const call = step.toolCalls[callIdx]!;
      const args = call.args;
      if (call.name === "run_command" || call.name === "bash" || call.name === "execute_command") {
        const cmd = String(args["CommandLine"] ?? args["command"] ?? "").trim();
        if (cmd) {
          const paired = steps[i + 1 + callIdx];
          const fallbackNext = steps[i + 1];
          const resStep = paired?.type === "GENERIC" ? paired : fallbackNext?.type === "GENERIC" ? fallbackNext : undefined;
          const nextOut = resStep ? resStep.content : "";
          const errMatch = resStep?.error ?? nextOut.split("\n").find((l) => ERROR_LINE_RE.test(l));
          recentCommands.push({
            stepIndex: step.stepIndex,
            command: cmd.slice(0, 200),
            exitOrError: errMatch ? errMatch.trim().slice(0, 200) : null,
          });
          if (args["IsDaemon"] === true || /background task/i.test(nextOut)) {
            backgroundWork.push(`[cmd step ${step.stepIndex}] ${cmd.slice(0, 200)}`);
          }
        }
      }
      if (["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content"].includes(call.name)) {
        const p = String(args["Path"] ?? args["AbsolutePath"] ?? args["TargetFile"] ?? args["file_path"] ?? "").trim();
        if (p) modifiedSet.add(p);
      }
      if (call.name === "invoke_subagent") {
        const role = String(args["Role"] ?? args["TypeName"] ?? "subagent").slice(0, 80);
        const typeName = String(args["TypeName"] ?? "subagent").slice(0, 40);
        const prompt = String(args["Prompt"] ?? "").replace(/\s+/g, " ").slice(0, 120);
        const paired = steps[i + 1 + callIdx];
        const fallbackNext = steps[i + 1];
        const resStep = paired?.type === "GENERIC" ? paired : fallbackNext?.type === "GENERIC" ? fallbackNext : undefined;
        const parsedHandle = resStep ? parseSubagentResult(resStep.content) : null;
        if (parsedHandle) {
          subagentMap.set(parsedHandle.conversationId, {
            conversationId: parsedHandle.conversationId,
            role,
            typeName,
            logPath: parsedHandle.logPath,
            status: "running",
          });
          backgroundWork.push(`[subagent step ${step.stepIndex}] ${role} (${parsedHandle.conversationId}): ${prompt}`);
        } else {
          backgroundWork.push(`[subagent step ${step.stepIndex}] ${role}: ${prompt}`);
        }
      }
      if (call.name === "manage_subagents") {
        const action = String(args["Action"] ?? "");
        if (action === "kill_all") {
          for (const h of subagentMap.values()) {
            if (h.status !== "killed") h.status = "killed";
          }
        } else if (action === "kill" && Array.isArray(args["ConversationIds"])) {
          for (const id of args["ConversationIds"]) {
            if (typeof id === "string") {
              const h = subagentMap.get(id);
              if (h) h.status = "killed";
            }
          }
        }
      }
    }

    if (step.type === "SYSTEM_MESSAGE") {
      const senderMatch = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(step.content);
      if (senderMatch?.[1]) {
        const h = subagentMap.get(senderMatch[1]);
        if (h && h.status === "running") h.status = "replied";
      }
    }

    if (step.type === "GENERIC" && (step.error || ERROR_LINE_RE.test(step.content))) {
      const errLines = step.error
        ? step.error.slice(0, 300)
        : step.content
            .split("\n")
            .filter((l) => ERROR_LINE_RE.test(l))
            .slice(0, 3)
            .join(" | ")
            .slice(0, 300);
      if (errLines) recentErrors.push({ stepIndex: step.stepIndex, snippet: errLines });
    }
  }

  const lines: string[] = ["## L0 Deterministic Hard State"];
  const modList = [...modifiedSet].slice(-25);
  if (modList.length > 0) {
    lines.push("### Modified Files", ...modList.map((f) => `- \`${f}\``));
  }
  const cmds = recentCommands.slice(-15);
  if (cmds.length > 0) {
    lines.push(
      "### Recent Commands",
      ...cmds.map((c) => `- [step ${c.stepIndex}] \`${c.command}\`${c.exitOrError ? ` -> ERR: ${c.exitOrError}` : ""}`),
    );
  }
  const errs = recentErrors.slice(-10);
  if (errs.length > 0) {
    lines.push("### Recent Errors", ...errs.map((e) => `- [step ${e.stepIndex}] ${e.snippet}`));
  }
  if (gitStatusSummary) {
    lines.push("### Git Status", "```", gitStatusSummary.slice(0, 2000), "```");
  }
  if (gitDiffStat) {
    lines.push("### Git Diff Stat", "```", gitDiffStat.slice(0, 2000), "```");
  }
  const subagents = [...subagentMap.values()].slice(-15);
  if (subagents.length > 0) {
    lines.push(
      "### Subagent Handles",
      ...subagents.map(
        (s) =>
          `- \`${s.conversationId}\` [${s.typeName} / ${s.role}] status=\`${s.status}\`${s.logPath ? ` log=\`${s.logPath}\`` : ""}`,
      ),
    );
  }
  const bg = backgroundWork.slice(-20);
  if (bg.length > 0) {
    lines.push("<background-work>", ...bg.map((b) => `- ${b.slice(0, 200)}`), "</background-work>");
  }

  return {
    recentCommands: cmds,
    recentErrors: errs,
    modifiedFiles: modList,
    gitStatusSummary,
    gitDiffStat,
    backgroundWork: bg,
    subagents,
    markdown: lines.join("\n"),
  };
}

export function extractL0HardState(steps: readonly AgyTranscriptStep[], cwd?: string | null): L0HardState {
  const gitStatusSummary = runGitSafeSync(cwd, ["status", "--short", "--branch"]);
  const gitDiffStat = runGitSafeSync(cwd, ["diff", "--stat"]);
  return buildL0FromStepsAndGit(steps, gitStatusSummary, gitDiffStat);
}

export async function extractL0HardStateAsync(steps: readonly AgyTranscriptStep[], cwd?: string | null): Promise<L0HardState> {
  const [gitStatusSummary, gitDiffStat] = await Promise.all([
    runGitSafeAsync(cwd, ["status", "--short", "--branch"]),
    runGitSafeAsync(cwd, ["diff", "--stat"]),
  ]);
  return buildL0FromStepsAndGit(steps, gitStatusSummary, gitDiffStat);
}

function renderStepAtLevel(
  step: AgyTranscriptStep,
  level: 0 | 1 | 2 | 3 | 4,
  userClipChars: number,
  skipAsKeepaliveAck: boolean,
): string | null {
  if (level === 4 || skipAsKeepaliveAck) return null;
  if (step.type === "USER_INPUT") {
    const clean = extractUserEnvelope(step.content);
    if (isKeepaliveStepText(clean)) return null;
    const text = level >= 2 ? clipHeadTail(clean, userClipChars) : clean;
    return `[step ${step.stepIndex} USER]\n${text}`;
  }
  if (level === 3) return null;
  if (step.type === "PLANNER_RESPONSE") {
    const parts: string[] = [];
    if (step.content.trim()) {
      parts.push(level >= 2 ? clipHeadTail(step.content, TRANSCRIPT_CLIP) : step.content);
    }
    if (step.toolCalls.length > 0) {
      const callStr = step.toolCalls
        .map((c) => {
          const argStr = JSON.stringify(c.args);
          const clipped = level >= 2 ? argStr.slice(0, 400) : level === 1 ? argStr.slice(0, TRANSCRIPT_CLIP) : argStr;
          return `${c.name}(${clipped})`;
        })
        .join("; ");
      parts.push(`Tools: ${callStr}`);
    }
    if (parts.length === 0) return null;
    return `[step ${step.stepIndex} ASSISTANT]\n${parts.join("\n")}`;
  }
  if (step.type === "GENERIC") {
    if (level === 2) return null;
    const out = level === 1 && step.content.length > TRANSCRIPT_CLIP
      ? `${step.content.slice(0, TRANSCRIPT_CLIP)}\n...[clipped ${step.content.length - TRANSCRIPT_CLIP} chars]`
      : step.content;
    if (!out.trim()) return null;
    return `[step ${step.stepIndex} TOOL_OUTPUT]\n${out}`;
  }
  return null;
}

export function buildDegradedTranscript(
  steps: readonly AgyTranscriptStep[],
  maxInputTokens = 80_000,
): { text: string; maxLevelUsed: 0 | 1 | 2 | 3 | 4 } {
  const skipSynthetic = buildSyntheticStepMask(steps);

  const userClipChars = Math.max(1_000, Math.min(8_000, Math.floor((maxInputTokens * 4) / 3)));
  const levels = new Array<0 | 1 | 2 | 3 | 4>(steps.length).fill(0);
  const rendered = steps.map((s, idx) => renderStepAtLevel(s, 0, userClipChars, skipSynthetic[idx]!));
  const costs = rendered.map((r) => (r ? estimateTokens(r) + 1 : 0));
  let totalTokens = costs.reduce((a, b) => a + b, 0);

  const joinRendered = (): string => rendered.filter((r): r is string => r !== null).join("\n\n");

  let maxLevelUsed: 0 | 1 | 2 | 3 | 4 = 0;
  if (totalTokens <= maxInputTokens) return { text: joinRendered(), maxLevelUsed };

  for (const targetLevel of [1, 2, 3, 4] as const) {
    maxLevelUsed = targetLevel;
    const stopIdx = targetLevel === 4 ? Math.max(0, steps.length - 2) : steps.length;
    for (let i = 0; i < stopIdx; i += 1) {
      if (levels[i] === targetLevel) continue;
      levels[i] = targetLevel;
      const nextStr = renderStepAtLevel(steps[i]!, targetLevel, userClipChars, skipSynthetic[i]!);
      const nextCost = nextStr ? estimateTokens(nextStr) + 1 : 0;
      totalTokens += nextCost - costs[i]!;
      rendered[i] = nextStr;
      costs[i] = nextCost;
      if (totalTokens <= maxInputTokens) {
        return { text: joinRendered(), maxLevelUsed };
      }
    }
  }

  const finalJoined = joinRendered();
  const charBudget = Math.max(400, maxInputTokens * 4);
  return { text: finalJoined.length > charBudget ? finalJoined.slice(-charBudget) : finalJoined, maxLevelUsed: 4 };
}

export function extractL2RawUserTail(steps: readonly AgyTranscriptStep[], tokenBudget = 20_000): string {
  const blocks: string[] = [];
  let used = 0;

  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]!;
    if (step.type !== "USER_INPUT") continue;
    const clean = extractUserEnvelope(step.content).trim();
    if (!clean || isKeepaliveStepText(clean)) continue;

    let body = clean;
    const header = `### User Message (step ${step.stepIndex})\n`;
    const fullCost = estimateTokens(header + body);

    if (fullCost > tokenBudget) {
      if (blocks.length > 0) break;
      const charsPerTok = clean.length / Math.max(1, fullCost);
      body = clipHeadTail(clean, Math.max(200, Math.floor((tokenBudget - 32) * charsPerTok)));
    }

    const block = header + body;
    const cost = estimateTokens(block);
    if (used + cost > tokenBudget && blocks.length > 0) break;
    blocks.unshift(block);
    used += cost;
  }

  if (blocks.length === 0) return "";
  return ["## L2 Verbatim Recent User Requests", ...blocks].join("\n\n");
}

export function buildL3Pointer(transcriptPath: string, steps: readonly AgyTranscriptStep[]): string {
  const userIndices = steps
    .filter((s) => s.type === "USER_INPUT" && !isKeepaliveStepText(s.content))
    .map((s) => s.stepIndex);
  const firstStep = steps[0]?.stepIndex ?? 0;
  const lastStep = steps.at(-1)?.stepIndex ?? 0;
  return [
    "## L3 Raw Transcript Archive Pointer",
    `- Previous full transcript: \`${transcriptPath}\``,
    `- Step range: \`${firstStep}..${lastStep}\` (${steps.length} total steps)`,
    `- Key USER_INPUT step_index values: ${userIndices.slice(-20).join(", ") || "none"}`,
    "- If you need exact earlier tool outputs, code snippets, or full logs omitted above, inspect this file directly with `read_file`.",
  ].join("\n");
}

export function extractCompactionBundle(params: {
  transcriptPath: string;
  rawJsonl?: string;
  cwd?: string | null;
  rawUserTailTokens?: number;
  maxSummarizerInputTokens?: number;
}): ExtractedCompactionBundle {
  const raw = params.rawJsonl ?? (existsSync(params.transcriptPath) ? readFileSync(params.transcriptPath, "utf8") : "");
  const steps = parseAgyTranscriptSteps(raw);
  const telemetry = computeTokenTelemetry(steps);
  const l0 = extractL0HardState(steps, params.cwd);
  const degraded = buildDegradedTranscript(steps, params.maxSummarizerInputTokens ?? 80_000);
  const l2RawUserTail = extractL2RawUserTail(steps, params.rawUserTailTokens ?? 20_000);
  const l3Pointer = buildL3Pointer(params.transcriptPath, steps);

  return {
    telemetry,
    l0,
    degradedTranscript: degraded.text,
    degradationLevel: degraded.maxLevelUsed,
    l2RawUserTail,
    l3Pointer,
    lastStepIndex: telemetry.lastStepIndex,
  };
}

export async function extractCompactionBundleAsync(params: {
  transcriptPath: string;
  rawJsonl?: string;
  cwd?: string | null;
  rawUserTailTokens?: number;
  maxSummarizerInputTokens?: number;
}): Promise<ExtractedCompactionBundle> {
  const raw = params.rawJsonl ?? (existsSync(params.transcriptPath) ? await Bun.file(params.transcriptPath).text() : "");
  const steps = parseAgyTranscriptSteps(raw);
  const telemetry = computeTokenTelemetry(steps);
  const l0 = await extractL0HardStateAsync(steps, params.cwd);
  const degraded = buildDegradedTranscript(steps, params.maxSummarizerInputTokens ?? 80_000);
  const l2RawUserTail = extractL2RawUserTail(steps, params.rawUserTailTokens ?? 20_000);
  const l3Pointer = buildL3Pointer(params.transcriptPath, steps);

  return {
    telemetry,
    l0,
    degradedTranscript: degraded.text,
    degradationLevel: degraded.maxLevelUsed,
    l2RawUserTail,
    l3Pointer,
    lastStepIndex: telemetry.lastStepIndex,
  };
}
