import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildNextHeadlessArgs, classifyAgyInvocation, runAgyWrapper } from "../src/core/agy-wrapper.ts";
import { computeTokenTelemetry, parseAgyTranscriptSteps, readTranscriptTelemetry } from "../src/core/compaction/extractor.ts";
import { planWindowsBatchSpawn, quoteWindowsBatchArg } from "../src/core/windows-batch.ts";
import { computeCacheSurvivalHistogram } from "../src/cli/doctor.ts";
import { AgyFixpackState } from "../src/core/state.ts";
// @ts-expect-error zero-dep ESM hook script
import { evaluateHeadlessCap, MAX_HEADLESS_SUMMARY_REQUESTS } from "../src/hooks/agy-headless-cap.mjs";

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

describe("headless relay: the in-session summary is the only relay path", () => {
  it("does not relay and returns agy's own exit code when the session never wrote its summary", async () => {
    const dir = tempDir("agy-fp-relay-nosummary-");
    try {
      const stateDir = join(dir, "state");
      const store = new AgyFixpackState(stateDir);
      store.updateConfig({ contextCap: 30_000 });
      const tx = join(dir, "tx.jsonl");
      writeFileSync(tx, [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Refactor the parser" }),
        agyPlannerStep(1, 3_000, 28_000),
      ].join("\n") + "\n");
      const calls: string[][] = [];
      const code = await runAgyWrapper(["-p", "Refactor the parser"], {
        env: {},
        cwd: dir,
        stateDir,
        isTTY: false,
        resolveRealAgy: () => "/usr/bin/agy",
        spawnInherit: async (cmd, opts) => {
          calls.push(cmd);
          const sentinel = opts.env["AGY_FIXPACK_HEADLESS_SENTINEL"]!;
          // The cap hook asked twice, the model ignored both requests, and agy (with its own compaction) finished.
          writeFileSync(`${sentinel}.summary-request.json`, JSON.stringify({
            conversationId: "c1",
            transcriptPath: tx,
            usedTokens: 31_000,
            summaryFile: join(dir, ".agy-fixpack-summary-never-written.tmp.md"),
            requests: 2,
            abandoned: true,
          }));
          return { exitCode: 3 };
        },
      });
      expect(code).toBe(3);
      expect(calls.length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("relays to Gen #2 from the summary file when the model wrote it and ended its turn", async () => {
    const dir = tempDir("agy-fp-relay-summary-");
    try {
      const stateDir = join(dir, "state");
      const store = new AgyFixpackState(stateDir);
      store.updateConfig({ contextCap: 30_000 });
      const tx = join(dir, "tx.jsonl");
      writeFileSync(tx, [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Refactor the parser" }),
        agyPlannerStep(1, 3_000, 28_000),
      ].join("\n") + "\n");
      const calls: string[][] = [];
      const code = await runAgyWrapper(["-p", "Refactor the parser"], {
        env: {},
        cwd: dir,
        stateDir,
        isTTY: false,
        resolveRealAgy: () => "/usr/bin/agy",
        spawnInherit: async (cmd, opts) => {
          calls.push(cmd);
          const sentinel = opts.env["AGY_FIXPACK_HEADLESS_SENTINEL"]!;
          if (calls.length === 1) {
            const summaryFile = join(dir, ".agy-fixpack-summary-gen1.tmp.md");
            writeFileSync(summaryFile, "## Objective\nIN-SESSION-SUMMARY-MARKER refactor the parser.\n\n## Next Move\nContinue in src/parser.ts.");
            writeFileSync(`${sentinel}.summary-request.json`, JSON.stringify({ conversationId: "c1", transcriptPath: tx, usedTokens: 31_000, summaryFile, requests: 1 }));
          }
          return { exitCode: 0 };
        },
      });
      expect(code).toBe(0);
      expect(calls.length).toBe(2);
      const prompt = calls[1]![calls[1]!.indexOf("-p") + 1]!;
      expect(prompt).toContain("[AGY-FIXPACK HANDOFF Gen #2]");
      const handoffPath = /read "([^"]+)" with read_file/i.exec(prompt)![1]!;
      // pid + random nonce in the name so concurrent relays never collide
      expect(basename(handoffPath)).toMatch(new RegExp(`^headless-gen-2-${process.pid}-1-[0-9a-f]{8}\\.md$`));
      const body = readFileSync(handoffPath, "utf8");
      expect(body).toContain("IN-SESSION-SUMMARY-MARKER");
      expect(body.trimEnd().endsWith("Refactor the parser")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("headless -p argument parsing", () => {
  it("keeps a prompt that starts with '-' and replaces it in the Gen #2 argv", () => {
    const argv = ["--model", "gemini-4", "-p", "- fix A\n- fix B"];
    expect(classifyAgyInvocation(argv, { env: {}, isTTY: false }).headlessPrompt).toBe("- fix A\n- fix B");
    expect(buildNextHeadlessArgs(argv, "BOOT")).toEqual(["--model", "gemini-4", "-p", "BOOT"]);

    const argv2 = ["--print", "-- notes first", "--sandbox"];
    expect(classifyAgyInvocation(argv2, { env: {}, isTTY: false }).headlessPrompt).toBe("-- notes first");
    expect(buildNextHeadlessArgs(argv2, "BOOT")).toEqual(["--print", "BOOT", "--sandbox"]);
  });

  it("treats a leading positional as the prompt when -p has no value of its own", () => {
    const argv = ["Fix the tests", "-p", "--model", "gemini-4"];
    const c = classifyAgyInvocation(argv, { env: {}, isTTY: false });
    expect(c.route).toBe("headless-print");
    expect(c.headlessPrompt).toBe("Fix the tests");
    expect(buildNextHeadlessArgs(argv, "BOOT")).toEqual(["-p", "BOOT", "--model", "gemini-4"]);
  });

  it("still supports -p separated from its prompt by options and the inline form", () => {
    expect(buildNextHeadlessArgs(["-p", "-c", "Old task"], "BOOT")).toEqual(["-p", "BOOT"]);
    expect(classifyAgyInvocation(["-p", "-c", "Old task"], { env: {}, isTTY: false }).headlessPrompt).toBe("Old task");
    expect(buildNextHeadlessArgs(["--prompt=Old task", "--mode", "plan"], "BOOT")).toEqual(["--prompt", "BOOT", "--mode", "plan"]);
    expect(buildNextHeadlessArgs(["--model", "m", "-r", "c-1", "-p", "Old"], "BOOT")).toEqual(["--model", "m", "-p", "BOOT"]);
  });
});

describe("headless cap hook", () => {
  it("neither asks nor stops when the summary request cannot be recorded", () => {
    const dir = tempDir("agy-fp-cap-reqfail-");
    try {
      const sentinel = join(dir, "cap-n1.json");
      // A directory squatting on the request path makes the atomic rename fail.
      mkdirSync(`${sentinel}.summary-request.json`);
      const tx = join(dir, "transcript_full.jsonl");
      writeFileSync(tx, agyPlannerStep(1, 5_000, 30_000) + "\n");
      const out = evaluateHeadlessCap(
        { conversationId: "c1", transcriptPath: tx, cwd: dir },
        { headlessSentinel: sentinel, headlessCap: 30_000, headlessSessionFile: "" },
      );
      expect(out).toEqual({});
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks a bounded number of times when the summary is ignored, never hard-stops, and stops once it is written", () => {
    const dir = tempDir("agy-fp-cap-bounded-");
    try {
      const sentinel = join(dir, "cap-n2.json");
      const tx = join(dir, "transcript_full.jsonl");
      writeFileSync(tx, agyPlannerStep(1, 5_000, 30_000) + "\n");
      const call = () => evaluateHeadlessCap(
        { conversationId: "c1", transcriptPath: tx, cwd: dir },
        { headlessSentinel: sentinel, headlessCap: 30_000, headlessSessionFile: "" },
      ) as { terminationBehavior?: string; injectSteps?: Array<{ systemMessage?: { systemMessage: string } }> };
      const requestFile = `${sentinel}.summary-request.json`;

      const outs = [];
      for (let i = 0; i < MAX_HEADLESS_SUMMARY_REQUESTS; i += 1) outs.push(call());
      for (const out of outs) {
        expect(out.terminationBehavior).toBe("");
        expect(out.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("[AGY_FIXPACK_COMPACT_SUMMARIZE:n2]");
      }
      const request = JSON.parse(readFileSync(requestFile, "utf8"));
      expect(request.requests).toBe(MAX_HEADLESS_SUMMARY_REQUESTS);
      // every request names the same summary file
      expect(outs[0]!.injectSteps![0]!.systemMessage!.systemMessage).toContain(request.summaryFile);

      // Ignored every time: stop asking, keep running (agy's own compaction takes over), never terminate.
      expect(call()).toEqual({});
      expect(JSON.parse(readFileSync(requestFile, "utf8")).abandoned).toBe(true);
      expect(call()).toEqual({});
      expect(existsSync(sentinel)).toBe(false);

      // A late summary still relays.
      writeFileSync(request.summaryFile, "## Objective\nLate summary for the parser refactor.\n\n## Next Move\nContinue in src/parser.ts.");
      const late = call();
      expect(late.terminationBehavior).toBe("terminate");
      expect(JSON.parse(readFileSync(sentinel, "utf8")).summaryFile).toBe(request.summaryFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses one token formula: agy input_tokens excludes cache reads, raw prompt counts include them", () => {
    const dir = tempDir("agy-fp-cap-tokens-");
    try {
      const run = (line: Record<string, unknown>, name: string) => {
        const tx = join(dir, `${name}.jsonl`);
        writeFileSync(tx, JSON.stringify(line) + "\n");
        return evaluateHeadlessCap(
          { conversationId: name, transcriptPath: tx, cwd: dir },
          { headlessSentinel: join(dir, `cap-${name}.json`), headlessCap: 15_000, headlessSessionFile: "" },
        ) as { terminationBehavior?: string; injectSteps?: unknown[] };
      };
      // agy shape: 6000 uncached + 9000 cached = 15000 -> cap reached (the summary request is injected)
      expect(run({ step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 6_000, cache_read_tokens: 9_000 }, "agy").injectSteps).toHaveLength(1);
      // raw Gemini shape: promptTokenCount 10000 already contains the 9000 cached tokens -> under the cap
      expect(run({ usage: { promptTokenCount: 10_000, cachedContentTokenCount: 9_000 } }, "gemini")).toEqual({});
      expect(run({ usage: { prompt_tokens: 10_000, cached_content_token_count: 9_000 } }, "openai")).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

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
