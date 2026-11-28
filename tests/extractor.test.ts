import { describe, expect, it } from "bun:test";
import {
  buildDegradedTranscript,
  buildL3Pointer,
  computeTokenTelemetry,
  estimateTokens,
  extractCompactionBundle,
  extractL0HardState,
  extractL2RawUserTail,
  parseAgyTranscriptSteps,
} from "../src/core/compaction/extractor.ts";
import { KEEPALIVE_MARKER_PREFIX, LEGACY_KEEPALIVE_MARKER_PREFIX } from "../src/shared/types.ts";

function jsonl(entries: unknown[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

describe("extractor: agy telemetry, CJK token math, L0/L2/L3 & 5-level degradation", () => {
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

  it("extracts L0 deterministic hard state (commands, errors, modified files, background-work)", () => {
    const raw = jsonl([
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Running tests and editing",
        tool_calls: [
          { name: "edit_file", args: { Path: "src/app.ts" } },
          { name: "run_command", args: { CommandLine: "bun test", IsDaemon: false } },
          { name: "invoke_subagent", args: { Role: "Auditor", Prompt: "Check security" } },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        content: "FAIL src/app.test.ts\nAssertionError: expected 1 to be 2",
      },
    ]);
    const steps = parseAgyTranscriptSteps(raw);
    const l0 = extractL0HardState(steps, null);
    expect(l0.modifiedFiles).toContain("src/app.ts");
    expect(l0.recentCommands.length).toBe(1);
    expect(l0.recentErrors.length).toBe(1);
    expect(l0.backgroundWork.some((b) => b.includes("Auditor"))).toBe(true);
    expect(l0.markdown).toContain("<background-work>");
  });

  it("extracts structured subagent handles (conversationId, logPath, running/replied/killed status) into L0", () => {
    const id1 = "c42e85ff-551b-40eb-a966-ae0d68314d25";
    const id2 = "d9f9721d-ebb0-4619-818e-7b76a824ac21";
    const raw = jsonl([
      {
        step_index: 10,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Spawning auditors",
        tool_calls: [
          { name: "invoke_subagent", args: { Role: "Delta Auditor", TypeName: "research", Prompt: "Audit delta" } },
          { name: "invoke_subagent", args: { Role: "Live Watcher", TypeName: "self", Prompt: "Watch build" } },
        ],
      },
      {
        step_index: 11,
        type: "GENERIC",
        status: "DONE",
        content: `Created the following subagent:\n{\n  "conversationId": "${id1}",\n  "logAbsoluteUri": "file:///C:/Users/Test/.gemini/antigravity/brain/${id1}/.system_generated/logs/transcript.jsonl"\n}`,
      },
      {
        step_index: 12,
        type: "GENERIC",
        status: "DONE",
        content: `Created the following subagent:\n{\n  "conversationId": "${id2}",\n  "logAbsoluteUri": "file:///C:/Users/Test/.gemini/antigravity/brain/${id2}/.system_generated/logs/transcript.jsonl"\n}`,
      },
      {
        step_index: 13,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `[Message] timestamp=2026-11-28T09:51:12Z sender=${id1} priority=MESSAGE_PRIORITY_HIGH content=Audit complete`,
      },
    ]);
    const steps = parseAgyTranscriptSteps(raw);
    const l0 = extractL0HardState(steps, null);
    expect(l0.subagents.length).toBe(2);
    expect(l0.subagents[0]).toEqual({
      conversationId: id1,
      role: "Delta Auditor",
      typeName: "research",
      logPath: `C:/Users/Test/.gemini/antigravity/brain/${id1}/.system_generated/logs/transcript.jsonl`,
      status: "replied",
    });
    expect(l0.subagents[1]?.status).toBe("running");
    expect(l0.markdown).toContain("### Subagent Handles");
  });

  it("applies 5-level progressive degradation when input exceeds budget", () => {
    const bigPayload = "x".repeat(6000);
    const entries = [];
    for (let i = 0; i < 24; i += 3) {
      entries.push({ step_index: i, type: "USER_INPUT", status: "DONE", content: `User task ${i}` });
      entries.push({
        step_index: i + 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: `Plan ${i}`,
        tool_calls: [{ name: "read_file", args: { Path: `file-${i}.ts` } }],
      });
      entries.push({ step_index: i + 2, type: "GENERIC", status: "DONE", content: bigPayload });
    }
    const steps = parseAgyTranscriptSteps(jsonl(entries));
    const degraded = buildDegradedTranscript(steps, 1_500);
    expect(degraded.maxLevelUsed).toBeGreaterThanOrEqual(2);
    expect(degraded.text.length).toBeLessThan(bigPayload.length * 4);
  });

  it("retains verbatim L2 user tail while skipping both new and legacy keepalive pings and builds L3 archive pointer", () => {
    const raw = jsonl([
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nFirst requirement\n</USER_REQUEST>" },
      { step_index: 2, type: "USER_INPUT", status: "DONE", content: `${KEEPALIVE_MARKER_PREFIX}abc] Reply OK` },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "OK" },
      { step_index: 4, type: "USER_INPUT", status: "DONE", content: `${LEGACY_KEEPALIVE_MARKER_PREFIX}old] Reply OK` },
      { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "OK" },
      { step_index: 6, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nSecond critical constraint\n</USER_REQUEST>" },
    ]);
    const steps = parseAgyTranscriptSteps(raw);
    const l2 = extractL2RawUserTail(steps, 20_000);
    expect(l2).toContain("First requirement");
    expect(l2).toContain("Second critical constraint");
    expect(l2).not.toContain(KEEPALIVE_MARKER_PREFIX);
    expect(l2).not.toContain(LEGACY_KEEPALIVE_MARKER_PREFIX);

    const l3 = buildL3Pointer("/tmp/session/transcript_full.jsonl", steps);
    expect(l3).toContain("/tmp/session/transcript_full.jsonl");
    expect(l3).toContain("0, 6");

    const bundle = extractCompactionBundle({
      transcriptPath: "/tmp/session/transcript_full.jsonl",
      rawJsonl: raw,
    });
    expect(bundle.l2RawUserTail).toContain("Second critical constraint");
  });
});
