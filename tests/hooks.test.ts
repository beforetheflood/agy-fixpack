import { describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// @ts-expect-error zero-dep ESM hook script
import { buildBindingRecord, resolveFullTranscriptPath } from "../src/hooks/agy-session-start.mjs";
// @ts-expect-error zero-dep ESM hook script
import { checkFailureLedgerStrike, evaluateSubagentBudget } from "../src/hooks/agy-subagent-guard.mjs";
// @ts-expect-error zero-dep ESM hook script
import { evaluateToolUse } from "../src/hooks/agy-auto-approve.mjs";
// @ts-expect-error zero-dep ESM hook script
import { compressCliOutput, decodeBase64UrlCommand, encodeBase64UrlCommand, MAX_FILTERED_OUTPUT_BYTES, normalizeTerminalOutput } from "../src/hooks/cli-filter.mjs";
// @ts-expect-error zero-dep ESM hook script
import { appendAuditEntry, evaluatePreToolOutputFilter, shouldWrapCommand, trimToolOutputPayload } from "../src/hooks/agy-output-filter.mjs";
// @ts-expect-error zero-dep ESM hook script
import { checkFailureLedger, evaluateStopGate, isSubagentPayload } from "../src/hooks/agy-stop-guard.mjs";
import {
  AGY_FIXPACK_HOOK_PREFIX,
  getHookInstallStatus,
  installAgyFixpackHooks,
  LEGACY_HOOK_PREFIX,
  quoteShellArg,
  uninstallAgyFixpackHooks,
} from "../src/core/agy-binding.ts";

const HOOKS_DIR = resolve(import.meta.dir, "..", "src", "hooks");

function runNodeHook(scriptName: string, args: string[], stdinPayload?: unknown, envOverrides?: Record<string, string>) {
  const scriptPath = join(HOOKS_DIR, scriptName);
  return spawnSync("node", [scriptPath, ...args], {
    input: stdinPayload !== undefined ? JSON.stringify(stdinPayload) : "",
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, ...envOverrides },
  });
}

describe("hooks: standalone agy-fixpack zero-dep lifecycle hooks & binding", () => {
  it("agy-session-start derives transcript_full.jsonl and writes atomic pane binding via real node subprocess", () => {
    const full = resolveFullTranscriptPath(
      "/home/u/.gemini/antigravity-cli/brain/abc/.system_generated/logs/transcript.jsonl",
      "/home/u/.gemini/antigravity-cli",
      "abc",
    );
    expect(full.endsWith("transcript_full.jsonl")).toBe(true);

    const rec = buildBindingRecord(
      { conversationId: "conv-123", transcriptPath: "/tmp/logs/transcript.jsonl", cwd: "/repo" },
      { HERDR_PANE_ID: "pane-7" },
    );
    expect(rec?.sessionId).toBe("conv-123");
    expect(rec?.paneId).toBe("pane-7");
    expect(rec?.transcriptPath.endsWith("transcript_full.jsonl")).toBe(true);

    // Supports HC_TERMINAL_ID and HERDR_TERMINAL_ID for 0ms herdr-core (hc) binding
    const recHc = buildBindingRecord(
      { conversationId: "conv-hc", transcriptPath: "/tmp/logs/transcript.jsonl", cwd: "/repo" },
      { HC_TERMINAL_ID: "t-42", HERDR_PANE_ID: "fallback-pane" },
    );
    expect(recHc?.paneId).toBe("t-42");

    const recHerdrTerm = buildBindingRecord(
      { conversationId: "conv-ht", transcriptPath: "/tmp/logs/transcript.jsonl", cwd: "/repo" },
      { HERDR_TERMINAL_ID: "term-9" },
    );
    expect(recHerdrTerm?.paneId).toBe("term-9");

    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-sess-"));
    try {
      const bindDir = join(tmp, "bindings");
      const proc = runNodeHook(
        "agy-session-start.mjs",
        ["--binding-dir", bindDir],
        { conversationId: "conv-live", transcriptPath: join(tmp, "transcript.jsonl"), cwd: tmp },
        { HC_TERMINAL_ID: "hc-term-1" },
      );
      expect(proc.status).toBe(0);
      expect(JSON.parse(proc.stdout.trim())).toEqual({});
      const written = JSON.parse(readFileSync(join(bindDir, "pane-hc-term-1.json"), "utf8")) as {
        sessionId: string;
        paneId: string;
        transcriptPath: string;
      };
      expect(written.sessionId).toBe("conv-live");
      expect(written.paneId).toBe("hc-term-1");
      expect(written.transcriptPath.endsWith("transcript_full.jsonl")).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("agy-subagent-guard leaves subagents 100% untouched when --subagent-guard off is set, ignores main agent, and supports opt-in headless cap-stop", () => {
    expect(evaluateSubagentBudget({ contextTokens: 500_000 })).toEqual({});
    expect(evaluateSubagentBudget({ isSubagent: true, contextTokens: 200_000 }, { subagentGuard: false })).toEqual({});
    expect(evaluateSubagentBudget({ isSubagent: true, contextTokens: 350_000 }, { subagentGuard: false })).toEqual({});
    expect(evaluateSubagentBudget({ isSubagent: true, contextTokens: 450_000 }, { subagentGuard: false })).toEqual({});
    expect(evaluateSubagentBudget({ isSubagent: true, contextTokens: 600_000 }, { subagentGuard: false })).toEqual({});

    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-strike-"));
    try {
      for (let i = 0; i < 3; i += 1) {
        appendAuditEntry({ conversationId: "conv-s1", stepIdx: i, toolCall: { name: "run_command" }, error: "exit status 1" }, tmp);
      }
      expect(checkFailureLedgerStrike(tmp, "conv-s1", 3).struck).toBe(true);
      const firstWarn = evaluateSubagentBudget({ conversationId: "conv-s1" }, { stateDir: tmp }) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage: string } }>;
      };
      expect(firstWarn.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("3-STRIKE FAILURE LEDGER");
      expect(evaluateSubagentBudget({ conversationId: "conv-s1" }, { stateDir: tmp })).toEqual({});

      // Opt-in headless `-p` cap-stop: soft warn at headlessWarn, hard terminate + atomic sentinel at >= headlessCap
      const sentinelPath = join(tmp, "headless-sentinel.json");
      const warnRes = evaluateSubagentBudget(
        { conversationId: "conv-hl-1", contextTokens: 170_000, cwd: tmp },
        { headlessSentinel: sentinelPath, headlessCap: 200_000, headlessWarn: 160_000 },
      ) as { terminationBehavior?: string; injectSteps?: Array<{ systemMessage?: { systemMessage: string } }> };
      expect(warnRes.terminationBehavior).toBe("");
      expect(warnRes.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("HEADLESS CONTEXT WARNING");
      expect(existsSync(sentinelPath)).toBe(false);

      // Deduplicated soft warn does not repeat
      expect(
        evaluateSubagentBudget(
          { conversationId: "conv-hl-1", contextTokens: 175_000, cwd: tmp },
          { headlessSentinel: sentinelPath, headlessCap: 200_000, headlessWarn: 160_000 },
        ),
      ).toEqual({});

      // Hard terminate + atomic sentinel JSON write at >= cap (via real node subprocess)
      const capProc = runNodeHook(
        "agy-subagent-guard.mjs",
        [],
        { conversationId: "conv-hl-2", contextTokens: 205_000, transcriptPath: join(tmp, "t.jsonl"), cwd: tmp },
        {
          AGY_FIXPACK_HEADLESS_SENTINEL: sentinelPath,
          AGY_FIXPACK_HEADLESS_CAP: "200000",
          AGY_FIXPACK_HEADLESS_WARN: "160000",
        },
      );
      expect(capProc.status).toBe(0);
      const capOut = JSON.parse(capProc.stdout.trim()) as {
        terminationBehavior?: string;
        injectSteps?: Array<{ errorMessage?: { userMessage: string } }>;
      };
      expect(capOut.terminationBehavior).toBe("terminate");
      expect(capOut.injectSteps?.[0]?.errorMessage?.userMessage).toContain("headless cap-stop");
      expect(existsSync(sentinelPath)).toBe(true);
      const sentinelJson = JSON.parse(readFileSync(sentinelPath, "utf8")) as {
        reason: string;
        conversationId: string;
        usedTokens: number;
        capTokens: number;
      };
      expect(sentinelJson.reason).toBe("context_cap_reached");
      expect(sentinelJson.conversationId).toBe("conv-hl-2");
      expect(sentinelJson.usedTokens).toBe(205_000);
      expect(sentinelJson.capTokens).toBe(200_000);

      // Interactive main session without AGY_FIXPACK_HEADLESS_* env vars remains completely untouched
      const normalProc = runNodeHook(
        "agy-subagent-guard.mjs",
        [],
        { conversationId: "conv-main-normal", contextTokens: 450_000, cwd: tmp },
        { AGY_FIXPACK_HEADLESS_SENTINEL: "", AGY_FIXPACK_HEADLESS_CAP: "" },
      );
      expect(normalProc.status).toBe(0);
      expect(JSON.parse(normalProc.stdout.trim())).toEqual({});
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("cli-filter normalizes ANSI/CR, avoids '0 errors'/'0 fail' false positives, trims UTF-8 <= 7900B, and preserves real exit codes", () => {
    const rawSpinner = "\x1B[32mBuilding...\x1B[0m\r\x1B[2KStep 1/3\rStep 3/3 done\n\x1B]0;title\x07OK";
    expect(normalizeTerminalOutput(rawSpinner)).toBe("Step 3/3 done\nOK");

    const cmd = `bun test "src/my file.ts" --filter '中文'`;
    const enc = encodeBase64UrlCommand(cmd);
    expect(enc.startsWith("b:")).toBe(true);
    expect(decodeBase64UrlCommand(enc)).toBe(cmd);

    const zeroErrLines = [
      ...Array.from({ length: 300 }, (_, i) => `compiled module ${i} ${"x".repeat(40)}`),
      "Found 0 errors. 42 pass, 0 fail, 0 warnings, errors: 0",
    ];
    const zeroRes = compressCliOutput(zeroErrLines.join("\n"), MAX_FILTERED_OUTPUT_BYTES);
    expect(zeroRes.trimmed).toBe(true);
    expect(Buffer.byteLength(zeroRes.text, "utf8")).toBeLessThanOrEqual(MAX_FILTERED_OUTPUT_BYTES);
    expect(zeroRes.text).not.toContain("failure match(es)");
    expect(zeroRes.text).toContain("agy-fixpack trimmed");

    const cjkPayload = Array.from({ length: 400 }, (_, i) => `第${i}行 测试输出 🚀 ${"中".repeat(20)}`).join("\n");
    const cjkRes = compressCliOutput(cjkPayload, MAX_FILTERED_OUTPUT_BYTES);
    expect(cjkRes.trimmed).toBe(true);
    expect(Buffer.byteLength(cjkRes.text, "utf8")).toBeLessThanOrEqual(MAX_FILTERED_OUTPUT_BYTES);

    const failLines = Array.from({ length: 400 }, (_, i) =>
      i === 250 ? "FAIL test/auth.test.ts: AssertionError mismatch" : `ok line ${i} ${".".repeat(40)}`,
    );
    const failRes = trimToolOutputPayload(failLines.join("\n"), 8800);
    expect(failRes.trimmed).toBe(true);
    expect(Buffer.byteLength(failRes.text, "utf8")).toBeLessThanOrEqual(8800);
    expect(failRes.text).toContain("AssertionError mismatch");

    const exit42Cmd = `node -e "for (let i = 0; i < 600; i++) console.log('line ' + i + ' ' + 'a'.repeat(80)); console.error('FAIL boom_marker_42'); process.exit(42)"`;
    const proc42 = runNodeHook("cli-filter.mjs", ["--cap-bytes", String(MAX_FILTERED_OUTPUT_BYTES), "--b64", encodeBase64UrlCommand(exit42Cmd)]);
    expect(proc42.status).toBe(42);
    expect(Buffer.byteLength(proc42.stdout, "utf8")).toBeLessThanOrEqual(MAX_FILTERED_OUTPUT_BYTES);
    expect(proc42.stdout).toContain("FAIL boom_marker_42");

    const exit0Cmd = `node -e "console.log('utf8-ok: 中文测试')"`;
    const proc0 = runNodeHook("cli-filter.mjs", ["--cap-bytes", String(MAX_FILTERED_OUTPUT_BYTES), "--b64", encodeBase64UrlCommand(exit0Cmd)]);
    expect(proc0.status).toBe(0);
    expect(proc0.stdout).toContain("utf8-ok: 中文测试");
  }, 20_000);

  it("agy-output-filter handles PreToolUse overwrite, --default-decision ask/allow, PostToolUse audit, and internal summarizer env", () => {
    expect(shouldWrapCommand("bun test tests/hooks.test.ts")).toBe(true);
    expect(shouldWrapCommand("npm run build")).toBe(true);
    expect(shouldWrapCommand("pytest tests/test_app.py")).toBe(true);
    expect(shouldWrapCommand("python -m pytest tests/")).toBe(true);
    expect(shouldWrapCommand("make test")).toBe(true);
    expect(shouldWrapCommand("git log -n 20")).toBe(true);
    expect(shouldWrapCommand("git -C D:\\Project\\repo --no-pager log -p -n 15")).toBe(true);
    expect(shouldWrapCommand('git -C "C:\\My Repo" status')).toBe(true);
    expect(shouldWrapCommand("npm --prefix packages/app test")).toBe(true);
    expect(shouldWrapCommand("cargo test")).toBe(true);
    // Long-running servers, watchers, streaming logs, bare run commands, and verbatim diff/show MUST NOT be wrapped
    expect(shouldWrapCommand("bun test --watch")).toBe(false);
    expect(shouldWrapCommand("npm run dev")).toBe(false);
    expect(shouldWrapCommand("npm --prefix packages/app run dev")).toBe(false);
    expect(shouldWrapCommand("bun run dev")).toBe(false);
    expect(shouldWrapCommand("node server.js")).toBe(false);
    expect(shouldWrapCommand("docker compose up")).toBe(false);
    expect(shouldWrapCommand("kubectl logs -f pod/api")).toBe(false);
    expect(shouldWrapCommand("python manage.py runserver")).toBe(false);
    expect(shouldWrapCommand("cargo run")).toBe(false);
    expect(shouldWrapCommand("npx prisma migrate dev")).toBe(false);
    expect(shouldWrapCommand("git diff --stat")).toBe(false);
    expect(shouldWrapCommand("git -C D:\\Project\\repo diff --stat")).toBe(false);
    expect(shouldWrapCommand("git --no-pager show HEAD")).toBe(false);
    expect(shouldWrapCommand("bun test && rm -rf /")).toBe(false);
    expect(shouldWrapCommand("echo hi > out.txt")).toBe(false);
    expect(shouldWrapCommand("node cli-filter.mjs --b64 b:abc")).toBe(false);

    const wrapped = evaluatePreToolOutputFilter({
      toolCall: { name: "run_command", args: { CommandLine: "bun test" } },
    });
    expect(wrapped.decision).toBe("allow");
    expect(wrapped.overwrite?.CommandLine).toContain("cli-filter.mjs");
    expect(wrapped.overwrite?.CommandLine).toContain("--cap-bytes 7900");
    expect(wrapped.overwrite?.CommandLine).toContain(`--b64 ${encodeBase64UrlCommand("bun test")}`);
    if (process.platform === "win32") {
      expect(wrapped.overwrite?.CommandLine).toMatch(/;\s*exit \$LASTEXITCODE$/);
    }
    // Verify auto-approve unwraps cli-filter.mjs (including Windows `; exit $LASTEXITCODE`) cleanly
    const unwrappedAllow = evaluateToolUse(
      { cwd: process.cwd(), toolCall: { name: "run_command", args: { CommandLine: wrapped.overwrite?.CommandLine } } },
      "smart",
    );
    expect(unwrappedAllow.decision).toBe("allow");

    const standaloneAsk = evaluatePreToolOutputFilter(
      { toolCall: { name: "run_command", args: { CommandLine: "rm -rf /tmp/foo" } } },
      { defaultDecision: "ask" },
    );
    expect(standaloneAsk).toEqual({ decision: "ask" });

    // Recognizes both AGY_FIXPACK_INTERNAL_SUMMARIZER=1 and legacy AGY_NEXT_INTERNAL_SUMMARIZER=1
    const sumNew = runNodeHook("agy-output-filter.mjs", ["--phase", "pre"], undefined, { AGY_FIXPACK_INTERNAL_SUMMARIZER: "1" });
    expect(sumNew.status).toBe(0);
    expect(JSON.parse(sumNew.stdout.trim())).toEqual({ decision: "allow" });

    const sumLegacy = runNodeHook("agy-output-filter.mjs", ["--phase", "pre"], undefined, { AGY_NEXT_INTERNAL_SUMMARIZER: "1" });
    expect(sumLegacy.status).toBe(0);
    expect(JSON.parse(sumLegacy.stdout.trim())).toEqual({ decision: "allow" });

    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-audit-"));
    try {
      const postRes = runNodeHook(
        "agy-output-filter.mjs",
        ["--phase", "post", "--state-dir", tmp],
        { hookEventName: "PostToolUse", conversationId: "conv-a1", stepIdx: 4, toolCall: { name: "run_command" }, error: "exit status 1" },
      );
      expect(postRes.status).toBe(0);
      expect(JSON.parse(postRes.stdout.trim())).toEqual({});
      const auditContent = readFileSync(join(tmp, "agy-fixpack", "tool-audit.jsonl"), "utf8");
      expect(auditContent).toContain("conv-a1");
      expect(auditContent).toContain("exit status 1");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("agy-auto-approve enforces Layer-1 deny, self-protection, workflow ask, script allowlist, SSRF, and env/wrapper/git/rg bypasses", () => {
    expect(evaluateToolUse({ toolCall: { name: "read_file", args: { Path: "/home/u/.ssh/id_rsa" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "read_file", args: { Path: "/repo/.env" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "read_file", args: { Path: "/repo/.env." } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "grep_search", args: { SearchPath: "/home/u/.ssh" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "cat .env" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "git -C . --no-pager push -f origin main" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "rm -fr /" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "Remove-Item C:\\ -Force -Recurse" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "pwsh -ExecutionPolicy Bypass -File x.ps1" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "powershell -EncodedCommand SQBFAFgA" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "Start-Process powershell -Verb RunAs" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "LD_PRELOAD=/tmp/evil.so bun test" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "$env:NODE_OPTIONS='--require=./x.js'; bun test" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "GIT_SSH_COMMAND='sh -c evil' git status" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "read_url_content", args: { Url: "http://169.254.169.254/latest/meta-data/" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "read_url_content", args: { Url: "http://metadata.google.internal/computeMetadata/v1/" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "curl http://169.254.169.254/latest/meta-data/" } }, cwd: "/repo" }).decision).toBe("deny");

    // Self-protection (L0) denies writes to active hook configs & .git/{config,hooks};
    // hook source directories (`src/hooks/`, `plugins/.../hooks/`) escalate to L2/L3 (`ask`) so repo development isn't deadlocked.
    expect(evaluateToolUse({ toolCall: { name: "write_file", args: { Path: "/home/u/.gemini/config/hooks.json" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "write_file", args: { Path: "/repo/.agents/hooks.json" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "edit_file", args: { Path: "/repo/src/hooks/agy-auto-approve.mjs" } }, cwd: "/repo" }).decision).toBe("ask");
    expect(evaluateToolUse({ toolCall: { name: "edit_file", args: { Path: "/repo/plugins/agy-fixpack/hooks/agy-auto-approve.mjs" } }, cwd: "/repo" }).decision).toBe("ask");
    expect(evaluateToolUse({ toolCall: { name: "write_file", args: { Path: "/repo/.git/config" } }, cwd: "/repo" }).decision).toBe("deny");
    expect(evaluateToolUse({ toolCall: { name: "write_file", args: { Path: "/repo/.git/hooks/pre-commit" } }, cwd: "/repo" }).decision).toBe("deny");

    // Sensitive workflow writes return ask
    expect(evaluateToolUse({ toolCall: { name: "write_file", args: { Path: "/repo/.github/workflows/ci.yml" } }, cwd: "/repo" }).decision).toBe("ask");
    expect(evaluateToolUse({ toolCall: { name: "edit_file", args: { Path: "/repo/.husky/pre-commit" } }, cwd: "/repo" }).decision).toBe("ask");

    // Parent traversal `..` must NOT be stripped to `.`
    expect(evaluateToolUse({ toolCall: { name: "list_dir", args: { Path: ".." } }, cwd: "/repo/sub" }).decision).toBe("ask");
    expect(evaluateToolUse({ toolCall: { name: "list_dir", args: { Path: "/repo/sub/.." } }, cwd: "/repo/sub" }).decision).toBe("ask");

    // Safe package scripts vs ask
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "npm run test" } }, cwd: "/repo" }).decision).toBe("allow");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "bun run typecheck" } }, cwd: "/repo" }).decision).toBe("allow");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "pnpm run format" } }, cwd: "/repo" }).decision).toBe("allow");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "npm run deploy" } }, cwd: "/repo" }).decision).toBe("ask");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "bun test --preload ./evil.js" } }, cwd: "/repo" }).decision).toBe("ask");

    // Wrappers, rg --pre, mutating git branch/tag, and cli-filter unwrapping
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "timeout 10 bun test" } }, cwd: "/repo" }).decision).toBe("allow");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "env FOO=1 curl https://example.com" } }, cwd: "/repo" }).decision).toBe("ask");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: 'rg --pre ./evil.sh "foo" src/' } }, cwd: "/repo" }).decision).toBe("ask");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: 'rg "foo|bar" src/' } }, cwd: "/repo" }).decision).toBe("allow");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "git branch --show-current" } }, cwd: "/repo" }).decision).toBe("allow");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "git branch -D main" } }, cwd: "/repo" }).decision).toBe("ask");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "git tag -l" } }, cwd: "/repo" }).decision).toBe("allow");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "git tag v1.0.0" } }, cwd: "/repo" }).decision).toBe("ask");

    const managedFilter = join(HOOKS_DIR, "cli-filter.mjs");
    expect(
      evaluateToolUse({
        toolCall: { name: "run_command", args: { CommandLine: `node "${managedFilter}" --cap-bytes 7900 --b64 ${encodeBase64UrlCommand("bun test")}` } },
        cwd: "/repo",
      }).decision,
    ).toBe("allow");
    expect(
      evaluateToolUse({
        toolCall: { name: "run_command", args: { CommandLine: `node "${managedFilter}" --cap-bytes 7900 --b64 ${encodeBase64UrlCommand("npm run deploy")}` } },
        cwd: "/repo",
      }).decision,
    ).toBe("ask");
    // Unverified/spoofed cli-filter.mjs paths MUST NOT be unwrapped -> escalate to native `ask`
    expect(
      evaluateToolUse({
        toolCall: { name: "run_command", args: { CommandLine: `node "/hooks/cli-filter.mjs" --cap-bytes 7900 --b64 ${encodeBase64UrlCommand("bun test")}` } },
        cwd: "/repo",
      }).decision,
    ).toBe("ask");
    expect(
      evaluateToolUse({
        toolCall: { name: "run_command", args: { CommandLine: `node "./cli-filter.mjs" --cap-bytes 7900 --b64 ${encodeBase64UrlCommand("bun test")}; exit $LASTEXITCODE` } },
        cwd: "/repo",
      }).decision,
    ).toBe("ask");
    expect(
      evaluateToolUse({
        toolCall: { name: "run_command", args: { CommandLine: `node "${managedFilter}" --cap-bytes 7900 --b64 ${encodeBase64UrlCommand("rm -rf /")}` } },
        cwd: "/repo",
      }).decision,
    ).toBe("deny");

    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "docker compose up -d" } }, cwd: "/repo" }, "smart").decision).toBe("ask");
    expect(evaluateToolUse({ toolCall: { name: "run_command", args: { CommandLine: "docker compose up -d" } }, cwd: "/repo" }, "blacklist-only").decision).toBe("allow");

    const sumRes = runNodeHook("agy-auto-approve.mjs", ["--mode", "smart"], undefined, { AGY_FIXPACK_INTERNAL_SUMMARIZER: "1" });
    expect(sumRes.status).toBe(0);
    expect(JSON.parse(sumRes.stdout.trim())).toEqual({ decision: "allow" });
  }, 20_000);

  it("agy-auto-approve defeats new-file symlink/junction escapes outside workspace and into .ssh", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-symlink-"));
    try {
      const workspace = join(tmp, "workspace");
      const outside = join(tmp, "outside");
      const fakeSsh = join(tmp, "fakehome", ".ssh");
      mkdirSync(workspace, { recursive: true });
      mkdirSync(outside, { recursive: true });
      mkdirSync(fakeSsh, { recursive: true });

      const linkType = process.platform === "win32" ? "junction" : "dir";
      const linkOutside = join(workspace, "link-out");
      const linkSsh = join(workspace, "link-ssh");
      symlinkSync(outside, linkOutside, linkType);
      symlinkSync(fakeSsh, linkSsh, linkType);

      expect(
        evaluateToolUse({ toolCall: { name: "write_file", args: { Path: join(linkOutside, "new-sub", "new-file.txt") } }, cwd: workspace }).decision,
      ).toBe("ask");
      expect(
        evaluateToolUse({ toolCall: { name: "write_file", args: { Path: join(linkSsh, "authorized_keys") } }, cwd: workspace }).decision,
      ).toBe("deny");
      expect(
        evaluateToolUse({ toolCall: { name: "write_file", args: { Path: join(workspace, "src", "brand-new.ts") } }, cwd: workspace }).decision,
      ).toBe("allow");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("agy-auto-approve allows managed handoffs/*.md and agy brain transcripts outside workspace", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-handoff-"));
    try {
      const stateDir = join(tmp, "state");
      const home = join(tmp, "home");
      const repo = join(tmp, "repo");
      const handoffDir = join(stateDir, "agy-fixpack", "handoffs");
      const brainDir = join(home, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "logs");
      mkdirSync(handoffDir, { recursive: true });
      mkdirSync(brainDir, { recursive: true });
      mkdirSync(repo, { recursive: true });

      const handoffMd = join(handoffDir, "pane1-insession-123.md");
      const transcriptFull = join(brainDir, "transcript_full.jsonl");

      expect(
        evaluateToolUse({ toolCall: { name: "write_file", args: { Path: handoffMd } }, cwd: repo }, "smart", { stateDir, home }).decision,
      ).toBe("allow");
      expect(
        evaluateToolUse({ toolCall: { name: "read_file", args: { Path: handoffMd } }, cwd: repo }, "smart", { stateDir, home }).decision,
      ).toBe("allow");
      expect(
        evaluateToolUse({ toolCall: { name: "read_file", args: { Path: transcriptFull } }, cwd: repo }, "smart", { stateDir, home }).decision,
      ).toBe("allow");
      expect(
        evaluateToolUse({ toolCall: { name: "write_file", args: { Path: transcriptFull } }, cwd: repo }, "smart", { stateDir, home }).decision,
      ).toBe("ask");
      expect(
        evaluateToolUse({ toolCall: { name: "write_file", args: { Path: join(handoffDir, ".env") } }, cwd: repo }, "smart", { stateDir, home }).decision,
      ).toBe("deny");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("agy-stop-guard skips subagents, /goal, /swarm, synthetic [AGY_FIXPACK_*]/[AGY_NEXT_*] turns; enforces 3-retry cap, stall guard & 3-strike ledger", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-stop-"));
    try {
      const stateDir = join(tmp, "state");

      expect(
        evaluateStopGate(
          { isSubagent: true, terminationReason: "NO_TOOL_CALL", cwd: "/repo" },
          { verifyCmd: "bun test", hasDirtyChanges: () => true, runVerify: () => { throw new Error("fail"); } },
        ),
      ).toEqual({ decision: "allow" });

      const subTr = join(tmp, "sub-transcript.jsonl");
      writeFileSync(subTr, JSON.stringify({ type: "SYSTEM", content: "You are a subagent assigned to inspect tests." }) + "\n");
      expect(isSubagentPayload({ transcriptPath: subTr })).toBe(true);
      expect(
        evaluateStopGate(
          { terminationReason: "NO_TOOL_CALL", cwd: "/repo", transcriptPath: subTr },
          { verifyCmd: "bun test", hasDirtyChanges: () => true, runVerify: () => { throw new Error("fail"); } },
        ),
      ).toEqual({ decision: "allow" });

      for (const prompt of ["/goal finish overnight refactor", "/swarm fix all bugs"]) {
        expect(
          evaluateStopGate(
            { terminationReason: "NO_TOOL_CALL", lastUserInput: prompt, cwd: "/repo" },
            { verifyCmd: "bun test", hasDirtyChanges: () => true, runVerify: () => { throw new Error("fail"); } },
          ),
        ).toEqual({ decision: "allow" });
      }

      // Synthetic [AGY_FIXPACK_*] and legacy [AGY_NEXT_*] markers both skip
      for (const marker of ["[AGY_FIXPACK_COMPACT_SUMMARIZE:t1] Summarize...", "[AGY_NEXT_KEEPALIVE:k1] ok"]) {
        const synthTr = join(tmp, `synth-${Math.random().toString(36).slice(2)}.jsonl`);
        writeFileSync(synthTr, JSON.stringify({ step_index: 5, type: "USER_INPUT", status: "DONE", content: marker }) + "\n");
        expect(
          evaluateStopGate(
            { terminationReason: "NO_TOOL_CALL", continuationActive: false, cwd: "/repo", transcriptPath: synthTr },
            { verifyCmd: "bun test", hasDirtyChanges: () => true, runVerify: () => { throw new Error("should not run"); } },
          ),
        ).toEqual({ decision: "allow" });
      }

      // Bounded 3-retry cap
      let fpSeq = 0;
      const runRetry = () =>
        evaluateStopGate(
          { conversationId: "conv-retry-3", terminationReason: "NO_TOOL_CALL", continuationActive: false, cwd: "/repo" },
          {
            stateDir,
            verifyCmd: "bun test",
            maxRetries: 3,
            getWorkspaceFingerprint: () => `fp-${++fpSeq}`,
            runVerify: () => { throw new Error("1 test failed"); },
          },
        ) as { decision: string; reason?: string };

      expect(runRetry().decision).toBe("continue");
      expect(runRetry().decision).toBe("continue");
      expect(runRetry().decision).toBe("continue");
      expect(runRetry()).toEqual({ decision: "allow" });
      expect(existsSync(join(stateDir, "agy-fixpack", "stop-state", "conv-retry-3.json"))).toBe(true);

      // No-progress stall guard
      let verifyCalls = 0;
      const stallRun = () =>
        evaluateStopGate(
          { conversationId: "conv-stall", terminationReason: "NO_TOOL_CALL", continuationActive: false, cwd: "/repo" },
          {
            stateDir,
            verifyCmd: "bun test",
            getWorkspaceFingerprint: () => "same-hash-123",
            runVerify: () => { verifyCalls += 1; throw new Error("still failing"); },
          },
        );
      expect(stallRun().decision).toBe("continue");
      expect(verifyCalls).toBe(1);
      expect(stallRun()).toEqual({ decision: "allow" });
      expect(verifyCalls).toBe(1);

      // 3-strike failure ledger release
      for (let i = 0; i < 3; i += 1) {
        appendAuditEntry({ conversationId: "conv-3strike", stepIdx: i, toolCall: { name: "run_command" }, error: "boom" }, stateDir);
      }
      expect(checkFailureLedger(stateDir, "conv-3strike", 3).struck).toBe(true);
      expect(
        evaluateStopGate(
          { conversationId: "conv-3strike", terminationReason: "NO_TOOL_CALL", cwd: "/repo" },
          { stateDir, verifyCmd: "bun test", getWorkspaceFingerprint: () => "fp-strike", runVerify: () => { throw new Error("fail"); } },
        ),
      ).toEqual({ decision: "allow" });

      // Real git repo + real node subprocess stall release
      const gitRepo = join(tmp, "repo");
      mkdirSync(gitRepo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: gitRepo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: gitRepo });
      writeFileSync(join(gitRepo, "a.txt"), "initial\n");
      execFileSync("git", ["add", "a.txt"], { cwd: gitRepo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: gitRepo });
      writeFileSync(join(gitRepo, "a.txt"), "modified\n");

      const subPayload = { conversationId: "conv-git-sub", terminationReason: "NO_TOOL_CALL", continuationActive: false, cwd: gitRepo };
      const subEnv = { AGY_FIXPACK_VERIFY_CMD: 'node -e "process.exit(1)"' };
      const p1 = runNodeHook("agy-stop-guard.mjs", ["--state-dir", stateDir], subPayload, subEnv);
      expect(p1.status).toBe(0);
      expect((JSON.parse(p1.stdout.trim()) as { decision: string }).decision).toBe("continue");

      const p2 = runNodeHook("agy-stop-guard.mjs", ["--state-dir", stateDir], subPayload, subEnv);
      expect(p2.status).toBe(0);
      expect(JSON.parse(p2.stdout.trim())).toEqual({ decision: "allow" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("agy-binding manages agy-fixpack-* hooks, cleans legacy agy-next-* hooks, supports configurable outputCapBytes, preserves user hooks, and refuses corrupt JSON", () => {
    expect(AGY_FIXPACK_HOOK_PREFIX).toBe("agy-fixpack-");
    expect(LEGACY_HOOK_PREFIX).toBe("agy-next-");
    expect(quoteShellArg("C:\\Users\\Alice Smith\\hooks\\a.mjs")).not.toContain("\n");
    if (process.platform === "win32") {
      expect(quoteShellArg("C:\\")).toBe('"C:\\\\"');
      expect(quoteShellArg("C:\\100%\\dir\\")).toBe('"C:\\100%%\\dir"');
    } else {
      expect(quoteShellArg("/tmp/it's/dir/")).toBe("'/tmp/it'\\''s/dir'");
    }

    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-bind-"));
    try {
      const home = join(tmp, "home");
      const stateDir = join(tmp, "state");
      const hooksPath = join(home, ".gemini", "config", "hooks.json");
      mkdirSync(join(home, ".gemini", "config"), { recursive: true });

      // Pre-seed user hook + legacy agy-next hook
      writeFileSync(
        hooksPath,
        JSON.stringify({
          "user-custom-hook": { Stop: [{ type: "command", command: "echo keep", timeout: 5 }] },
          "agy-next-session-start": { SessionStart: [{ type: "command", command: "echo old", timeout: 5 }] },
        }),
      );

      // Module B alone (moduleD: "unchanged") + custom outputCapBytes 6400 -> --default-decision ask --cap-bytes 6400
      const st1 = installAgyFixpackHooks({
        home,
        stateDir,
        moduleB: "builtin-output-cap",
        outputCapBytes: 6400,
        moduleD: "unchanged",
      });
      expect(st1.installed).toBe(true);
      expect(st1.outputFilterInstalled).toBe(true);
      expect(st1.autoApproveInstalled).toBe(false);

      const soloCfg = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, { PreToolUse?: Array<{ hooks: Array<{ command: string }> }> }>;
      expect(soloCfg["user-custom-hook"]).toBeDefined();
      expect(soloCfg["agy-next-session-start"]).toBeUndefined();
      const soloCmd = soloCfg["agy-fixpack-output-filter"]?.PreToolUse?.[0]?.hooks?.[0]?.command ?? "";
      expect(soloCmd).toContain("--default-decision ask");
      expect(soloCmd).toContain("--cap-bytes 6400");

      // Module B + Module D -> --default-decision allow --cap-bytes 7900
      installAgyFixpackHooks({
        home,
        stateDir,
        moduleB: "builtin-output-cap",
        moduleD: "smart-pretooluse-gate",
      });
      const comboCfg = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, { PreToolUse?: Array<{ hooks: Array<{ command: string }> }> }>;
      const comboCmd = comboCfg["agy-fixpack-output-filter"]?.PreToolUse?.[0]?.hooks?.[0]?.command ?? "";
      expect(comboCmd).toContain("--default-decision allow");
      expect(comboCmd).toContain("--cap-bytes 7900");

      // Uninstall removes all agy-fixpack-* (and any legacy agy-next-*) while preserving user hook
      const un = uninstallAgyFixpackHooks(home);
      expect(un.removedKeys.length).toBeGreaterThanOrEqual(3);
      expect(getHookInstallStatus(home).installed).toBe(false);
      const afterCfg = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
      expect(afterCfg["user-custom-hook"]).toBeDefined();
      expect(Object.keys(afterCfg)).toEqual(["user-custom-hook"]);

      // Corrupt hooks.json throws instead of clobbering
      writeFileSync(hooksPath, "{ broken json", "utf8");
      expect(() => installAgyFixpackHooks({ home, stateDir })).toThrow(/Refusing to modify unparseable/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
