import { describe, expect, it } from "bun:test";
import { computeTokenTelemetry, estimateTokens, parseAgyTranscriptSteps } from "../src/core/compaction/extractor.ts";
import { KEEPALIVE_MARKER_PREFIX, LEGACY_KEEPALIVE_MARKER_PREFIX } from "../src/shared/types.ts";

function jsonl(entries: unknown[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

describe("extractor: agy telemetry and CJK token math", () => {
  it("reads agy top-level usage, model, and lastPlannerCreatedAtMs on TokenTelemetry", () => {
    const t1 = "2026-11-28T10:00:00.000Z";
    const t2 = "2026-11-28T10:04:15.500Z";
    const raw = jsonl([
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: t1, content: "<USER_REQUEST>\nFix bug\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: t2,
        model: "gemini-4-neon-high",
        input_tokens: 10_000,
        cache_read_tokens: 90_000,
        output_tokens: 500,
        content: "Checking...",
      },
    ]);
    const steps = parseAgyTranscriptSteps(raw);
    const telemetry = computeTokenTelemetry(steps);
    expect(telemetry.source).toBe("usage");
    expect(telemetry.usedTokens).toBe(100_000);
    expect(telemetry.cacheReadTokens).toBe(90_000);
    expect(telemetry.cacheHitRate).toBeCloseTo(0.9, 4);
    expect(telemetry.lastStepIndex).toBe(1);
    expect(telemetry.model).toBe("gemini-4-neon-high");
    expect(telemetry.lastPlannerCreatedAtMs).toBe(Date.parse(t2));
  });

  it("uses CJK-aware quarter-token math (0.25 tok/ASCII, 1.25 tok/CJK) in estimateTokens", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a".repeat(40))).toBe(10);
    expect(estimateTokens("中".repeat(40))).toBe(50);
    expect(estimateTokens("test你好世界")).toBe(6);

    const ts = "2026-11-28T11:30:00.000Z";
    const raw = jsonl([
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "请修复这个缓存命中率问题".repeat(10) },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "claude-sonnet-4-6", created_at: ts, content: "正在排查" },
    ]);
    const telemetry = computeTokenTelemetry(parseAgyTranscriptSteps(raw));
    expect(telemetry.source).toBe("estimated");
    expect(telemetry.model).toBe("claude-sonnet-4-6");
    expect(telemetry.lastPlannerCreatedAtMs).toBe(Date.parse(ts));
    expect(telemetry.usedTokens).toBe(155);
  });

});
