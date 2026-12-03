import { describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// @ts-expect-error zero-dep ESM hook script
import { decodeCommandOutput, detectProjectVerifyCmd, evaluateStopGate, onlyNonCodeChanges, parsePorcelainPaths, readLatestUserTurnFromTranscript } from "../src/hooks/agy-stop-guard.mjs";
// @ts-expect-error zero-dep ESM hook script
import { formatStatusLine, truncateVisible, updateDailyStats, visibleWidth } from "../src/hooks/agy-statusline.mjs";
// @ts-expect-error zero-dep ESM hook script
import { resolveFullTranscriptPath } from "../src/hooks/agy-session-start.mjs";

const HOOKS_DIR = resolve(import.meta.dir, "..", "src", "hooks");

function withTmp<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function userStep(stepIndex: number, text: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    step_index: stepIndex,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: `2026-12-01T10:00:${String(stepIndex).padStart(2, "0")}Z`,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>`,
    ...extra,
  }) + "\n";
}

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "a.txt"), "initial\n");
  execFileSync("git", ["add", "a.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

describe("stop guard: per-turn retry budget, untracked progress, output decoding", () => {
  it("gives a new user turn a fresh retry budget after the previous turn exhausted it", () => {
    withTmp("agy-fp-misc-stop-", (tmp) => {
      const stateDir = join(tmp, "state");
      const tr = join(tmp, "transcript_full.jsonl");
      writeFileSync(tr, userStep(0, "fix the tests") + JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL" }) + "\n");
      let fp = 0;
      const run = () =>
        evaluateStopGate(
          { conversationId: "conv-turns", terminationReason: "NO_TOOL_CALL", cwd: "/repo", transcriptPath: tr },
          { stateDir, verifyCmd: "bun test", maxRetries: 2, getWorkspaceFingerprint: () => `fp-${++fp}`, runVerify: () => { throw new Error("1 failed"); } },
        ) as { decision: string; reason?: string };

      expect(run().decision).toBe("continue");
      expect(run().decision).toBe("continue");
      expect(run()).toMatchObject({ decision: "allow" });

      // Continuations injected by agy or carrying this guard's own reason are not a new user turn.
      appendFileSync(tr, JSON.stringify({ step_index: 2, source: "SYSTEM", type: "USER_INPUT", content: "keep going" }) + "\n");
      appendFileSync(tr, userStep(3, "[agy-fixpack stop-test-gate (2/2)] Verification command `bun test` failed"));
      expect(run()).toMatchObject({ decision: "allow" });

      // The user types the same prompt again: a new step, so a fresh budget.
      appendFileSync(tr, userStep(4, "fix the tests"));
      expect(run().decision).toBe("continue");
      expect(run().decision).toBe("continue");
      expect(run()).toMatchObject({ decision: "allow" });
    });
  });

  it("identifies user turns in the userInput.userResponse transcript shape", () => {
    withTmp("agy-fp-misc-stop-", (tmp) => {
      const tr = join(tmp, "transcript_full.jsonl");
      writeFileSync(tr, JSON.stringify({ stepIndex: 7, userInput: { userResponse: "[AGY_FIXPACK_KEEPALIVE:k1] Reply OK" } }) + "\n");
      expect(readLatestUserTurnFromTranscript(tr)?.text).toBe("[AGY_FIXPACK_KEEPALIVE:k1] Reply OK");
      expect(
        evaluateStopGate(
          { terminationReason: "NO_TOOL_CALL", cwd: "/repo", transcriptPath: tr },
          { verifyCmd: "bun test", hasDirtyChanges: () => true, runVerify: () => { throw new Error("should not run"); } },
        ),
      ).toMatchObject({ decision: "allow" });
    });
  });

  it("finds the latest user prompt even when tool output pushes it beyond the first tail window", () => {
    withTmp("agy-fp-misc-stop-", (tmp) => {
      const tr = join(tmp, "transcript_full.jsonl");
      writeFileSync(tr, userStep(0, "big turn") + JSON.stringify({ step_index: 1, type: "GENERIC", content: "x".repeat(100_000) }) + "\n");
      expect(readLatestUserTurnFromTranscript(tr)?.text).toBe("big turn");
    });
  });

  it("treats an edit to an untracked file as progress instead of a stall", () => {
    withTmp("agy-fp-misc-stop-", (tmp) => {
      const repo = join(tmp, "repo");
      initRepo(repo);
      writeFileSync(join(repo, "new-test.ts"), "expect(1).toBe(2)\n");
      const stateDir = join(tmp, "state");
      let verifyCalls = 0;
      const run = () =>
        evaluateStopGate(
          { conversationId: "conv-untracked", terminationReason: "NO_TOOL_CALL", cwd: repo },
          { stateDir, verifyCmd: "bun test", maxRetries: 5, runVerify: () => { verifyCalls += 1; throw new Error("still failing"); } },
        ) as { decision: string };
      expect(run().decision).toBe("continue");
      writeFileSync(join(repo, "new-test.ts"), "expect(1).toBe(3)\n");
      expect(run().decision).toBe("continue");
      expect(verifyCalls).toBe(2);
      // No change at all is still a stall.
      expect(run()).toMatchObject({ decision: "allow" });
      expect(verifyCalls).toBe(2);
    });
  });

  it("decodes non-UTF-8 Windows console output (CP936) for the message shown to the model", () => {
    const gbk = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0xca, 0xa7, 0xb0, 0xdc]); // "测试失败" in GBK
    expect(decodeCommandOutput(gbk, { platform: "win32", locale: "zh-CN" })).toBe("测试失败");
    expect(decodeCommandOutput(gbk, { platform: "win32", locale: "en-US" })).toBe("测试失败");
    expect(decodeCommandOutput(Buffer.from("测试 failed", "utf8"), { platform: "win32", locale: "zh-CN" })).toBe("测试 failed");
    expect(decodeCommandOutput(gbk, { platform: "linux" })).toContain("�");
    expect(decodeCommandOutput("already text")).toBe("already text");

    const res = evaluateStopGate(
      { terminationReason: "NO_TOOL_CALL", cwd: "/repo" },
      {
        verifyCmd: "bun test",
        hasDirtyChanges: () => true,
        runVerify: () => {
          const err = new Error("Command failed") as Error & { stderr?: Buffer; stdout?: Buffer };
          err.stderr = Buffer.alloc(0);
          err.stdout = Buffer.from("2 tests 失败", "utf8");
          throw err;
        },
      },
    ) as { decision: string; reason: string };
    expect(res.decision).toBe("continue");
    expect(res.reason).toContain("2 tests 失败");
  });

  it("shows real verify command output (raw bytes) through the node hook", () => {
    withTmp("agy-fp-misc-stop-", (tmp) => {
      const repo = join(tmp, "repo");
      initRepo(repo);
      // A code file: a change limited to .txt/.md would skip the gate.
      writeFileSync(join(repo, "a.ts"), "changed\n");
      const p = spawnSync("node", [join(HOOKS_DIR, "agy-stop-guard.mjs"), "--state-dir", join(tmp, "state")], {
        input: JSON.stringify({ conversationId: "conv-out", terminationReason: "NO_TOOL_CALL", cwd: repo }),
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, AGY_FIXPACK_VERIFY_CMD: `node -e "process.stderr.write('断言失败 boom'); process.exit(1)"` },
      });
      const out = JSON.parse(p.stdout.trim()) as { decision: string; reason: string };
      expect(out.decision).toBe("continue");
      expect(out.reason).toContain("断言失败 boom");
    });
  });
});

describe("statusline: width source, wide characters, enabled flag, concurrent daily stats", () => {
  const basePayload = {
    conversation_id: "conv-w",
    model: { display_name: "Gemini 4 Neon (High)" },
    agent_state: "idle",
    context_window: { context_window_size: 1_000_000, total_input_tokens: 50_000, total_output_tokens: 100, current_usage: { input_tokens: 5000, cache_read_input_tokens: 45_000 } },
  };
  const runtimeCtx = {
    contextCap: 200_000,
    statusline: { enabled: true, preset: "balanced", stackWithDefault: false, showDailyStats: true, showQuota: true, showTier2Status: false },
    keepaliveEnabled: false,
    paneRuntime: null,
    daemonAlive: false,
    tier2Configured: false,
  };

  it("uses COLUMNS only when the payload carries no terminal_width", () => {
    const narrow = formatStatusLine(basePayload, { runtimeCtx, noColor: true, persist: false, env: { COLUMNS: "70" } }) as string;
    expect(narrow.split("\n")).toHaveLength(1);
    expect(visibleWidth(narrow)).toBeLessThanOrEqual(70);
    const fromPayload = formatStatusLine({ ...basePayload, terminal_width: 130 }, { runtimeCtx, noColor: true, persist: false, env: { COLUMNS: "70" } }) as string;
    expect(fromPayload.split("\n")).toHaveLength(2);
  });

  it("counts East Asian wide characters and emoji as two cells and never splits surrogate pairs", () => {
    expect(visibleWidth("abc")).toBe(3);
    expect(visibleWidth("测试")).toBe(4);
    expect(visibleWidth("🚀x")).toBe(3);
    expect(visibleWidth("é")).toBe(1);
    expect(visibleWidth("\x1B[31m测\x1B[0m")).toBe(2);

    const t = truncateVisible("🚀🚀🚀🚀", 6) as string;
    expect(t).toBe("🚀🚀…");
    expect(visibleWidth(t)).toBeLessThanOrEqual(6);
    expect(t.includes("\uD83D…")).toBe(false);

    const cjk = truncateVisible("模型名称很长很长", 9) as string;
    expect(cjk).toBe("模型名称…");
    expect(visibleWidth(cjk)).toBeLessThanOrEqual(9);

    const colored = truncateVisible("\x1B[1m\x1B[96m模型名称很长\x1B[0m", 7) as string;
    expect(visibleWidth(colored)).toBeLessThanOrEqual(7);
    expect(colored.endsWith("\x1B[0m…")).toBe(true);
  });

  it("prints nothing when statusline.enabled is false in config.json", () => {
    withTmp("agy-fp-misc-sl-", (tmp) => {
      mkdirSync(join(tmp, "agy-fixpack"), { recursive: true });
      writeFileSync(join(tmp, "agy-fixpack", "config.json"), JSON.stringify({ statusline: { enabled: false } }));
      expect(formatStatusLine({ ...basePayload, terminal_width: 120 }, { stateDir: tmp, noColor: true, persist: false })).toBe("");
    });
  });

  const payloadFor = (conv: string, input: number, output: number) => ({
    conversation_id: conv,
    agent_state: "idle",
    context_window: { total_input_tokens: input, total_output_tokens: output, current_usage: { input_tokens: input, output_tokens: output } },
  });

  it("keeps both panes' tokens when a concurrent write makes the rename fail with EPERM", () => {
    withTmp("agy-fp-misc-daily-", (tmp) => {
      const nowMs = Date.parse("2026-12-01T10:00:00Z");
      updateDailyStats(payloadFor("conv-a", 1000, 10), { stateDir: tmp, nowMs });
      let injected = false;
      const res = updateDailyStats(payloadFor("conv-a", 3000, 30), {
        stateDir: tmp,
        nowMs: nowMs + 300,
        renameImpl: (from: string, to: string) => {
          if (!injected) {
            injected = true;
            // Another pane writes its own update while this one holds stale data, then the rename collides.
            updateDailyStats(payloadFor("conv-b", 500, 5), { stateDir: tmp, nowMs: nowMs + 301 });
            const err = new Error("EPERM: operation not permitted, rename") as Error & { code: string };
            err.code = "EPERM";
            throw err;
          }
          renameSync(from, to);
        },
      });
      expect(injected).toBe(true);
      // Three requests: conv-a's two (1010 + 3030) and conv-b's one (505), none lost to the collision.
      expect(res.todayTotalTokens).toBe(1010 + 3030 + 505);
      const onDisk = JSON.parse(readFileSync(join(tmp, "agy-fixpack", "statusline-daily.json"), "utf8"));
      expect(onDisk.totalInput + onDisk.totalOutput).toBe(4545);
    });
  });

  it("self-heals without double counting when another pane's entry is overwritten", () => {
    withTmp("agy-fp-misc-daily-", (tmp) => {
      const nowMs = Date.parse("2026-12-01T10:00:00Z");
      const file = join(tmp, "agy-fixpack", "statusline-daily.json");
      updateDailyStats(payloadFor("conv-a", 1000, 0), { stateDir: tmp, nowMs });
      const snapshot = readFileSync(file, "utf8");
      updateDailyStats(payloadFor("conv-b", 400, 0), { stateDir: tmp, nowMs: nowMs + 1 });
      // A stale writer puts back the old file, losing conv-b's update entirely.
      writeFileSync(file, snapshot);
      const healed = updateDailyStats(payloadFor("conv-b", 400, 0), { stateDir: tmp, nowMs: nowMs + 2 });
      expect(healed.todayTotalTokens).toBe(1400);
      // Further refreshes with the same counters add nothing.
      expect(updateDailyStats(payloadFor("conv-a", 1000, 0), { stateDir: tmp, nowMs: nowMs + 3 }).todayTotalTokens).toBe(1400);
      expect(updateDailyStats(payloadFor("conv-b", 400, 0), { stateDir: tmp, nowMs: nowMs + 4 }).todayTotalTokens).toBe(1400);
    });
  });

  it("drops a daily file from the previous format (it summed total_input_tokens, which is not the requests' input)", () => {
    withTmp("agy-fp-misc-daily-", (tmp) => {
      const nowMs = Date.parse("2026-12-01T10:00:00Z");
      const d = new Date(nowMs);
      const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      mkdirSync(join(tmp, "agy-fixpack"), { recursive: true });
      writeFileSync(
        join(tmp, "agy-fixpack", "statusline-daily.json"),
        JSON.stringify({ date: today, totalInput: 900, totalOutput: 100, totalCacheRead: 0, totalCacheCreate: 0, conversations: { "conv-a": { lastInput: 900, lastOutput: 100, lastCacheRead: 0, lastCacheCreate: 0 } } }),
      );
      expect(updateDailyStats(payloadFor("conv-a", 900, 100), { stateDir: tmp, nowMs }).todayTotalTokens).toBe(1000);
      expect(updateDailyStats(payloadFor("conv-a", 1000, 100), { stateDir: tmp, nowMs: nowMs + 1 }).todayTotalTokens).toBe(2100);
      expect(JSON.parse(readFileSync(join(tmp, "agy-fixpack", "statusline-daily.json"), "utf8")).version).toBe(3);
    });
  });
});

describe("session start: transcript path", () => {
  it("keeps transcript.jsonl when agy left it without a transcript_full.jsonl, otherwise names the full transcript", () => {
    withTmp("agy-fp-misc-ss-", (tmp) => {
      const logs = join(tmp, "brain", "s1", ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      const compact = join(logs, "transcript.jsonl");
      // Not written yet (normal at SessionStart): expect the full transcript agy will create.
      expect(resolveFullTranscriptPath(compact, tmp, "s1")).toBe(join(logs, "transcript_full.jsonl"));
      // Just written alongside (full file may follow within milliseconds): still the full transcript.
      writeFileSync(compact, "{}\n");
      expect(resolveFullTranscriptPath(compact, tmp, "s1")).toBe(join(logs, "transcript_full.jsonl"));
      // Compact-only layout: the compact file has been around with no full file.
      const old = new Date(Date.now() - 60_000);
      utimesSync(compact, old, old);
      expect(resolveFullTranscriptPath(compact, tmp, "s1")).toBe(compact);
      writeFileSync(join(logs, "transcript_full.jsonl"), "{}\n");
      expect(resolveFullTranscriptPath(compact, tmp, "s1")).toBe(join(logs, "transcript_full.jsonl"));
    });
  });
});

// Field report (Windows): the full suite took ~69 s while the gate killed it at 50 s and reported a failure; a
// docs-only change still ran the suite; a uv project ran the PATH python, which has no pytest.
describe("stop guard: docs-only changes, slow suites, project Python", () => {
  const stopPayload = (repo: string, tr: string) => ({ conversationId: "c-sg", terminationReason: "NO_TOOL_CALL", cwd: repo, transcriptPath: tr });

  it("does not run the tests when only documentation or images changed", () => {
    withTmp("agy-fp-sg-docs-", (tmp) => {
      const repo = join(tmp, "repo");
      mkdirSync(repo);
      initRepo(repo);
      const tr = join(tmp, "t.jsonl");
      writeFileSync(tr, userStep(0, "update the docs"));
      mkdirSync(join(repo, "docs"));
      writeFileSync(join(repo, "docs", "guide.md"), "# guide\n");
      writeFileSync(join(repo, "README.md"), "readme\n");
      let ran = 0;
      const opts = { stateDir: join(tmp, "s"), verifyCmd: "bun test", runVerify: () => { ran += 1; throw new Error("1 failed"); } };
      expect(evaluateStopGate(stopPayload(repo, tr), opts)).toMatchObject({ decision: "allow", reason: "only documentation or images changed" });
      expect(ran).toBe(0);
      // One code file among them: the gate runs.
      writeFileSync(join(repo, "a.txt"), "changed\n");
      writeFileSync(join(repo, "src.ts"), "export {}\n");
      expect(evaluateStopGate(stopPayload(repo, tr), opts).decision).toBe("continue");
      expect(ran).toBe(1);
    });
  });

  it("parses porcelain paths, renames included", () => {
    expect(parsePorcelainPaths(" M README.md\n?? docs/a.md\nR  old.ts -> notes.md\n")).toEqual(["README.md", "docs/a.md", "notes.md"]);
    expect(onlyNonCodeChanges(["README.md", "docs/a.md", "LICENSE", "img/x.png"])).toBe(true);
    expect(onlyNonCodeChanges(["README.md", "src/a.ts"])).toBe(false);
    expect(onlyNonCodeChanges([])).toBe(false);
  });

  it("a suite that outlives the timeout does not block the stop; a real failure still does", () => {
    withTmp("agy-fp-sg-slow-", (tmp) => {
      const repo = join(tmp, "repo");
      mkdirSync(repo);
      initRepo(repo);
      writeFileSync(join(repo, "a.ts"), "x\n");
      const tr = join(tmp, "t.jsonl");
      writeFileSync(tr, userStep(0, "change code"));
      const slow = evaluateStopGate(stopPayload(repo, tr), { stateDir: join(tmp, "s1"), verifyCmd: "sleep 5", timeoutSec: 1 });
      expect(slow.decision).toBe("allow");
      expect(slow.reason).toMatch(/did not finish within 1 s/);
      const failing = evaluateStopGate(stopPayload(repo, tr), { stateDir: join(tmp, "s2"), verifyCmd: "exit 3", timeoutSec: 10 });
      expect(failing.decision).toBe("continue");
    });
  });

  it("runs pytest with the project's own Python: .venv first, then uv, then PATH python", () => {
    withTmp("agy-fp-sg-py-", (tmp) => {
      writeFileSync(join(tmp, "pyproject.toml"), "[project]\nname='x'\n");
      expect(detectProjectVerifyCmd(tmp)).toBe("python -m pytest -q");
      writeFileSync(join(tmp, "uv.lock"), "");
      expect(detectProjectVerifyCmd(tmp)).toBe("uv run --frozen pytest -q");
      const bin = process.platform === "win32" ? join(tmp, ".venv", "Scripts") : join(tmp, ".venv", "bin");
      mkdirSync(bin, { recursive: true });
      const py = join(bin, process.platform === "win32" ? "python.exe" : "python");
      writeFileSync(py, "");
      expect(detectProjectVerifyCmd(tmp)).toBe(`"${py}" -m pytest -q`);
    });
  });
});
