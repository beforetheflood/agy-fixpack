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
  let compactedSinceReply = false;

  for (const step of steps) {
    if (step.stepIndex > lastStepIndex) lastStepIndex = step.stepIndex;
    if (step.type === "CHECKPOINT") compactedSinceReply = true;
    if (step.type === "PLANNER_RESPONSE") {
      compactedSinceReply = false;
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
      compactedSinceReply,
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
    compactedSinceReply,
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
