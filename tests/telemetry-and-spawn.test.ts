import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { computeTokenTelemetry, parseAgyTranscriptSteps, readTranscriptTelemetry } from "../src/core/compaction/extractor.ts";
import { planWindowsBatchSpawn, quoteWindowsBatchArg } from "../src/core/windows-batch.ts";
import { computeCacheSurvivalHistogram } from "../src/cli/doctor.ts";
import { AgyFixpackState } from "../src/core/state.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// Synthetic steps in the shape agy 1.5 writes to transcript_full.jsonl: usage sits on PLANNER_RESPONSE
// steps as `input_tokens` (uncached part only) + `cache_read_tokens` + `output_tokens`.
function agyPlannerStep(stepIndex: number, input: number, cacheRead: number, createdAt = "2026-11-30T10:00:00Z"): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: createdAt,
    model: "gemini-4-neon-medium",
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: 200,
    content: "working",
  });
}

describe("extractor token telemetry", () => {
  it("sums agy's uncached input with cache reads and does not double count inclusive prompt counts", () => {
    const agy = computeTokenTelemetry(parseAgyTranscriptSteps(agyPlannerStep(3, 2_496, 8_272) + "\n"));
    expect(agy.usedTokens).toBe(10_768);
    expect(agy.cacheHitRate!).toBeCloseTo(8_272 / 10_768, 5);

    const gemini = computeTokenTelemetry(parseAgyTranscriptSteps(JSON.stringify({
      step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", usage: { promptTokens: 10_000, cachedContentTokenCount: 9_000 },
    }) + "\n"));
    expect(gemini.usedTokens).toBe(10_000);
    expect(gemini.cacheHitRate!).toBeCloseTo(0.9, 5);
  });

  it("finds the last usage record and model behind a tool output larger than the 256 KiB tail", () => {
    const dir = tempDir("agy-fp-extract-bigtail-");
    try {
      const tx = join(dir, "transcript_full.jsonl");
      writeFileSync(tx, [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "run the build" }),
        agyPlannerStep(1, 4_000, 60_000),
        JSON.stringify({ step_index: 2, type: "RUN_COMMAND", status: "DONE", content: "x".repeat(400 * 1024) }),
      ].join("\n") + "\n");
      const t = readTranscriptTelemetry(tx)!;
      expect(t.source).toBe("usage");
      expect(t.usedTokens).toBe(64_000);
      expect(t.model).toBe("gemini-4-neon-medium");
      expect(t.lastPlannerCreatedAtMs).toBe(Date.parse("2026-11-30T10:00:00Z"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("doctor cache survival histogram", () => {
  it("computes the hit rate from the context size, not from prompt + cached", () => {
    const home = tempDir("agy-fp-doctor-hist-");
    try {
      const sess = join(home, ".gemini", "antigravity-cli", "brain", "s1");
      mkdirSync(sess, { recursive: true });
      writeFileSync(join(sess, "transcript_full.jsonl"), [
        JSON.stringify({ created_at: "2026-11-30T10:00:00Z", usage: { promptTokens: 10_000, cachedContentTokenCount: 0 } }),
        // 60% of a 10000-token prompt served from cache: counts as survived
        JSON.stringify({ created_at: "2026-11-30T10:00:30Z", usage: { promptTokens: 10_000, cachedContentTokenCount: 6_000 } }),
      ].join("\n") + "\n");
      const h = computeCacheSurvivalHistogram(home);
      expect(h.totalTransitions).toBe(1);
      expect(h.totalSurvived).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Windows .cmd/.bat spawning", () => {
  it("routes batch files through cmd.exe /d /s /c with a verbatim, escaped command line", () => {
    const plan = planWindowsBatchSpawn(["C:\\Users\\u\\My Tools\\agy.cmd", "-p", 'Read "prompt.md" & <x> 100%'], "win32");
    expect(plan.windowsVerbatimArguments).toBe(true);
    expect(plan.cmd).toEqual([
      "cmd.exe",
      "/d",
      "/s",
      "/c",
      '""C:\\Users\\u\\My Tools\\agy.cmd" "-p" "Read ""prompt.md"" & <x> 100%%cd:~,%""',
    ]);
  });

  it("leaves executables and non-Windows platforms untouched and refuses line breaks", () => {
    expect(planWindowsBatchSpawn(["C:\\agy\\agy.exe", "-p", "a b"], "win32")).toEqual({ cmd: ["C:\\agy\\agy.exe", "-p", "a b"], windowsVerbatimArguments: false });
    expect(planWindowsBatchSpawn(["/usr/bin/agy.cmd", "x"], "linux").windowsVerbatimArguments).toBe(false);
    expect(quoteWindowsBatchArg("C:\\dir\\")).toBe('"C:\\dir\\\\"');
    expect(quoteWindowsBatchArg('a\\"b')).toBe('"a\\\\""b"');
    expect(() => quoteWindowsBatchArg("line1\nline2")).toThrow();
  });
});
