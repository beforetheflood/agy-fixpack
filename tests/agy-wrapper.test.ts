import { describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  buildNextHeadlessArgs,
  classifyAgyInvocation,
  readConversationMap,
  resolveMappedConversationId,
  runAgyWrapper,
} from "../src/core/agy-wrapper.ts";
import {
  AGY_FIXPACK_SHIM_MARKER,
  getAgyShimStatus,
  installAgyShim,
  resolveRealAgyBinary,
  uninstallAgyShim,
} from "../src/core/shim-manager.ts";
import { AgyFixpackState } from "../src/core/state.ts";

describe("state: 100k-450k contextCap clamping, raw user tail scaling & statusline config", () => {
  it("clamps contextCap to 30k-450k, scales the raw user tail for small caps, and mirrors config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-state-cap-"));
    try {
      const store = new AgyFixpackState(dir);
      const tooLow = store.updateConfig({ contextCap: 20_000 });
      expect(tooLow.contextCap).toBe(30_000);
      const low = store.updateConfig({ contextCap: 40_000, rawUserTailTokens: 20_000 });
      expect(low.contextCap).toBe(40_000);
      expect(low.rawUserTailTokens).toBe(10_000);

      const high = store.updateConfig({ contextCap: 900_000 });
      expect(high.contextCap).toBe(450_000);

      const mid = store.updateConfig({
        contextCap: 250_000,
        statusline: {
          ...store.getConfig().statusline,
          preset: "full",
          stackWithDefault: true,
          showTps: false,
        },
      });
      expect(mid.contextCap).toBe(250_000);
      expect(mid.statusline.preset).toBe("full");
      expect(mid.statusline.stackWithDefault).toBe(true);
      expect(mid.statusline.showTps).toBe(false);

      // Reload from disk and verify config.json mirror
      const reloaded = new AgyFixpackState(dir);
      expect(reloaded.getConfig().contextCap).toBe(250_000);
      expect(reloaded.getConfig().statusline.preset).toBe("full");
      const mirrored = JSON.parse(readFileSync(join(store.pluginDir, "config.json"), "utf8"));
      expect(mirrored.contextCap).toBe(250_000);
      expect(mirrored.statusline.stackWithDefault).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("shim-manager: Windows user PATH prepend/remove", () => {
  it("prepends the shim dir once, preserves other entries and the value type, and removes only our entry", async () => {
    const { computeWindowsUserPath, syncWindowsUserPath } = await import("../src/core/shim-manager.ts");
    expect(computeWindowsUserPath("C:\\a;%USERPROFILE%\\bin", "C:\\Users\\u\\.local\\bin\\agy-fixpack-shim", "add")).toBe("C:\\Users\\u\\.local\\bin\\agy-fixpack-shim;C:\\a;%USERPROFILE%\\bin");
    expect(computeWindowsUserPath("c:\\users\\u\\.local\\bin\\agy-fixpack-shim\\;C:\\a", "C:\\Users\\u\\.local\\bin\\agy-fixpack-shim", "remove")).toBe("C:\\a");
    let stored = { value: "C:\\x;%LOCALAPPDATA%\\agy\\bin", type: "REG_EXPAND_SZ" as const };
    let broadcasts = 0;
    const runner = { readUserPath: () => stored, writeUserPath: (value: string, type: "REG_EXPAND_SZ" | "REG_SZ") => { stored = { value, type: type as "REG_EXPAND_SZ" }; }, broadcast: () => { broadcasts += 1; } };
    const shim = "C:\\Users\\u\\.local\\bin\\agy-fixpack-shim";
    expect(syncWindowsUserPath(shim, "add", runner).changed).toBe(true);
    expect(syncWindowsUserPath(shim, "add", runner).changed).toBe(false); // idempotent
    expect(stored.value.startsWith(shim + ";")).toBe(true);
    expect(stored.type).toBe("REG_EXPAND_SZ");
    syncWindowsUserPath(shim, "remove", runner);
    expect(stored.value).toBe("C:\\x;%LOCALAPPDATA%\\agy\\bin");
    expect(broadcasts).toBe(2);
  });
});

describe("shim-manager: cross-platform PATH shim, real agy resolution & clean uninstall", () => {
  it("installs & uninstalls Windows and POSIX shims cleanly and skips shimDir when resolving real agy", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-shim-"));
    try {
      const fakeHome = join(dir, "home");
      const realBinDir = join(dir, "real-bin");
      mkdirSync(realBinDir, { recursive: true });

      const isWin = process.platform === "win32";
      const realAgyName = isWin ? "agy.exe" : "agy";
      const realAgyPath = join(realBinDir, realAgyName);
      writeFileSync(realAgyPath, isWin ? "MZ-fake-binary" : "#!/bin/sh\necho real\n", "utf8");
      if (!isWin) chmodSync(realAgyPath, 0o755);

      const shimDir = join(fakeHome, ".local", "bin", "agy-fixpack-shim");
      const env = {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        PATH: `${shimDir}${delimiter}${realBinDir}`,
      };

      const installed = installAgyShim({ home: fakeHome, shimDir, repoRoot: dir, env });
      expect(installed.installed).toBe(true);
      expect(installed.onPath).toBe(true);
      expect(existsSync(installed.shimPath)).toBe(true);
      const shimContent = readFileSync(installed.shimPath, "utf8");
      expect(shimContent).toContain(AGY_FIXPACK_SHIM_MARKER);
      expect(shimContent).toContain("agy-fixpack.ts");

      // Critical recursion test: shimDir is FIRST on PATH, yet resolveRealAgyBinary MUST return realAgyPath
      const resolvedReal = resolveRealAgyBinary({ shimDir, home: fakeHome, env });
      expect(resolvedReal?.toLowerCase()).toBe(realAgyPath.toLowerCase());
      expect(installed.realAgyPath?.toLowerCase()).toBe(realAgyPath.toLowerCase());

      // Also test cross-platform generation explicitly (POSIX + Windows)
      const posixShimDir = join(dir, "posix-shim");
      const posixRes = installAgyShim({ home: fakeHome, shimDir: posixShimDir, repoRoot: "/opt/agy-fixpack", platform: "linux", env: { PATH: "" } });
      expect(posixRes.shimPath.endsWith("agy")).toBe(true);
      expect(readFileSync(posixRes.shimPath, "utf8")).toContain("#!/bin/sh");

      const winShimDir = join(dir, "win-shim");
      const winRes = installAgyShim({ home: fakeHome, shimDir: winShimDir, repoRoot: "C:\\opt\\agy-fixpack", platform: "win32", env: { PATH: "" } });
      expect(winRes.shimPath.endsWith("agy.cmd")).toBe(true);
      expect(readFileSync(winRes.shimPath, "utf8")).toContain("@echo off");

      // Clean uninstall removes shim and empty directory
      const un = uninstallAgyShim({ home: fakeHome, shimDir, env });
      expect(un.removed).toBe(true);
      expect(un.status.installed).toBe(false);
      expect(existsSync(shimDir)).toBe(false);

      // Refuses to delete an unrelated binary without AGY_FIXPACK_SHIM_MARKER
      const foreignDir = join(dir, "foreign");
      mkdirSync(foreignDir, { recursive: true });
      const foreignFile = join(foreignDir, isWin ? "agy.cmd" : "agy");
      writeFileSync(foreignFile, "echo user custom script\n", "utf8");
      const unForeign = uninstallAgyShim({ home: fakeHome, shimDir: foreignDir, env });
      expect(unForeign.removed).toBe(false);
      expect(existsSync(foreignFile)).toBe(true);
      expect(getAgyShimStatus({ home: fakeHome, shimDir: foreignDir, env }).installed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("agy-wrapper: 4 deterministic Tier-2 routing paths & headless compaction relay", () => {
  it("classifies all 4 invocation routes accurately (meta bypass, in-herdr, plain-TTY, headless -p)", () => {
    expect(classifyAgyInvocation(["--help"], { env: {}, isTTY: true }).route).toBe("meta-bypass");
    expect(classifyAgyInvocation(["--version"], { env: {}, isTTY: true }).route).toBe("meta-bypass");
    expect(classifyAgyInvocation(["mcp", "list"], { env: {}, isTTY: true }).route).toBe("meta-bypass");
    expect(classifyAgyInvocation(["models"], { env: {}, isTTY: true }).route).toBe("meta-bypass");
    expect(classifyAgyInvocation(["acp"], { env: {}, isTTY: true }).route).toBe("meta-bypass");
    expect(classifyAgyInvocation(["--model", "gemini-4"], { env: { AGY_FIXPACK_BYPASS: "1" }, isTTY: true }).route).toBe("meta-bypass");

    // In-herdr interactive detection (all 3 env vars)
    expect(classifyAgyInvocation([], { env: { HC_TERMINAL_ID: "t3" }, isTTY: true }).route).toBe("in-herdr-interactive");
    expect(classifyAgyInvocation(["--continue"], { env: { HERDR_PANE_ID: "p1" }, isTTY: true }).route).toBe("in-herdr-interactive");
    expect(classifyAgyInvocation([], { env: { HERDR_TERMINAL_ID: "t9" }, isTTY: true }).route).toBe("in-herdr-interactive");

    // Plain TTY interactive
    expect(classifyAgyInvocation(["--model", "gemini-4"], { env: {}, isTTY: true }).route).toBe("plain-tty-interactive");

    // Headless -p / --print / --prompt takes precedence over herdr env (NO herdr!)
    const h1 = classifyAgyInvocation(["-p", "Fix tests", "--conversation", "c-1"], { env: { HC_TERMINAL_ID: "t3" }, isTTY: true });
    expect(h1.route).toBe("headless-print");
    expect(h1.headlessPrompt).toBe("Fix tests");
    expect(h1.conversationId).toBe("c-1");

    const h2 = classifyAgyInvocation(["--print=Summarize repo", "-r", "c-2"], { env: {}, isTTY: false });
    expect(h2.route).toBe("headless-print");
    expect(h2.headlessPrompt).toBe("Summarize repo");
    expect(h2.conversationId).toBe("c-2");

    // buildNextHeadlessArgs strips conversation/continue flags and preserves model/effort
    const nextArgs = buildNextHeadlessArgs(["--model", "gemini-4", "--conversation", "c-1", "-c", "-p", "Old task"], "NEW_BOOTSTRAP");
    expect(nextArgs).toEqual(["--model", "gemini-4", "-p", "NEW_BOOTSTRAP"]);
  });

  it("Path 1 (meta-bypass) execs real agy directly with AGY_FIXPACK_BYPASS=1 and zero hc/daemon calls", async () => {
    const inherited: Array<{ cmd: string[]; env: Record<string, string | undefined> }> = [];
    let daemonCalls = 0;
    let captureCalls = 0;

    const code = await runAgyWrapper(["models"], {
      env: {},
      isTTY: true,
      resolveRealAgy: () => "/usr/bin/agy",
      resolveHc: () => "/usr/local/bin/hc",
      ensureDaemon: () => { daemonCalls += 1; return true; },
      spawnCapture: async () => { captureCalls += 1; return { exitCode: 0, stdout: "", stderr: "" }; },
      spawnInherit: async (cmd, opts) => { inherited.push({ cmd, env: opts.env }); return { exitCode: 0 }; },
    });

    expect(code).toBe(0);
    expect(daemonCalls).toBe(0);
    expect(captureCalls).toBe(0);
    expect(inherited.length).toBe(1);
    expect(inherited[0]?.cmd).toEqual(["/usr/bin/agy", "models"]);
    expect(inherited[0]?.env["AGY_FIXPACK_BYPASS"]).toBe("1");
  });

  it("Path 2 (in-herdr-interactive) reuses existing herdr with ZERO double-wrap, ensures daemon, and runs real agy in place", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-wrap-herdr-"));
    try {
      const inherited: string[][] = [];
      let daemonCalls = 0;
      let hcCalls = 0;

      const code = await runAgyWrapper(["--continue"], {
        env: { HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: "/tmp/hc.sock" },
        cwd: dir,
        stateDir: join(dir, "state"),
        isTTY: true,
        resolveRealAgy: () => "/usr/bin/agy",
        resolveHc: () => "/usr/local/bin/hc",
        ensureDaemon: (_sd, dEnv) => {
          expect(dEnv["HC_TERMINAL_SOCKET"]).toBe("/tmp/hc.sock");
          daemonCalls += 1;
          return true;
        },
        spawnCapture: async () => { hcCalls += 1; return { exitCode: 0, stdout: "", stderr: "" }; },
        spawnInherit: async (cmd) => { inherited.push(cmd); return { exitCode: 0 }; },
      });

      expect(code).toBe(0);
      expect(daemonCalls).toBe(1);
      expect(hcCalls).toBe(0);
      expect(inherited).toEqual([["/usr/bin/agy", "--continue"]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Path 3 (plain-tty-interactive) auto-hosts via hc server start + daemon + hc run + hc attach, and falls back when hc is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-wrap-tty-"));
    try {
      const captured: string[][] = [];
      const inherited: string[][] = [];
      let daemonCalls = 0;

      const code = await runAgyWrapper(["--model", "gemini-4"], {
        env: {},
        cwd: dir,
        stateDir: join(dir, "state"),
        isTTY: true,
        resolveRealAgy: () => "/usr/bin/agy",
        resolveHc: () => "/usr/local/bin/hc",
        ensureDaemon: () => { daemonCalls += 1; return true; },
        spawnCapture: async (cmd) => {
          captured.push(cmd);
          if (cmd[1] === "run") {
            return { exitCode: 0, stdout: JSON.stringify({ address: "t42" }), stderr: "" };
          }
          if (cmd[1] === "get") {
            // agy exited with code 2 inside herdr: the wrapper must return it, then remove the terminal
            return { exitCode: 0, stdout: JSON.stringify({ address: "t42", state: "finished", exit_code: 2 }), stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        spawnInherit: async (cmd) => { inherited.push(cmd); return { exitCode: 0 }; },
      });

      expect(code).toBe(2);
      expect(captured.some((c) => c[1] === "rm" && c[2] === "t42")).toBe(true);
      expect(daemonCalls).toBe(1);
      expect(captured[0]).toEqual(["/usr/local/bin/hc", "server", "start"]);
      expect(captured[1]).toEqual([
        "/usr/local/bin/hc",
        "run",
        "--json",
        "--bg",
        "--no-parent",
        "--no-notify",
        "--cwd",
        dir,
        "--",
        "/usr/bin/agy",
        "--model",
        "gemini-4",
      ]);
      expect(inherited).toEqual([["/usr/local/bin/hc", "attach", "t42"]]);

      // Fallback when hc is not installed
      const fallbackInherited: string[][] = [];
      const fbCode = await runAgyWrapper(["--continue"], {
        env: {},
        cwd: dir,
        stateDir: join(dir, "state"),
        isTTY: true,
        resolveRealAgy: () => "/usr/bin/agy",
        resolveHc: () => null,
        spawnInherit: async (cmd) => { fallbackInherited.push(cmd); return { exitCode: 0 }; },
      });
      expect(fbCode).toBe(0);
      expect(fallbackInherited).toEqual([["/usr/bin/agy", "--continue"]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Path 4 (headless -p) intercepts cap sentinel, runs 4-layer compaction, relaunches Gen #2/#3, and maps --conversation IDs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-wrap-headless-"));
    try {
      const stateDir = join(dir, "state");
      const store = new AgyFixpackState(stateDir);
      store.updateConfig({ contextCap: 200_000 });

      const tx1 = join(dir, "tx-gen1.jsonl");
      writeFileSync(
        tx1,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nRefactor parser cleanly\n</USER_REQUEST>" }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-4-neon-high",
            input_tokens: 25_000,
            cache_read_tokens: 180_000,
            output_tokens: 400,
            content: "Refactored src/parser.ts",
            tool_calls: [{ name: "edit_file", args: { Path: "src/parser.ts" } }],
          }),
        ].join("\n") + "\n",
      );

      const tx2 = join(dir, "tx-gen2.jsonl");
      writeFileSync(
        tx2,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Continue parser tests" }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-4-neon-high",
            input_tokens: 20_000,
            cache_read_tokens: 185_000,
            output_tokens: 300,
            content: "Updated tests",
          }),
        ].join("\n") + "\n",
      );

      const calls: Array<{ cmd: string[]; env: Record<string, string | undefined> }> = [];
      let hcCalls = 0;

      const code = await runAgyWrapper(["--model", "gemini-4", "--conversation", "conv-logical-1", "-p", "Refactor parser cleanly"], {
        env: {},
        cwd: dir,
        stateDir,
        isTTY: false,
        resolveRealAgy: () => "/usr/bin/agy",
        resolveHc: () => "/usr/local/bin/hc",
        spawnCapture: async () => { hcCalls += 1; return { exitCode: 0, stdout: "", stderr: "" }; },
        spawnInherit: async (cmd, opts) => {
          calls.push({ cmd, env: opts.env });
          const sentinelPath = opts.env["AGY_FIXPACK_HEADLESS_SENTINEL"];
          if (calls.length === 1 && sentinelPath) {
            // Gen #1 wrote its in-session summary and hit the cap sentinel
            const summaryFile = join(dir, "summary-gen1.md");
            writeFileSync(summaryFile, "## Objective\nFinish parser refactor.\n\n## Next Move\nRun full test suite in tests/parser.test.ts.");
            writeFileSync(
              sentinelPath,
              JSON.stringify({ conversationId: "conv-logical-1", transcriptPath: tx1, usedTokens: 205_000, summaryFile }),
              "utf8",
            );
            return { exitCode: 1 };
          }
          if (calls.length === 2 && sentinelPath) {
            // Gen #2 hits cap sentinel with new physical conversationId
            const summaryFile = join(dir, "summary-gen2.md");
            writeFileSync(summaryFile, "## Objective\nFinish parser tests.\n\n## Next Move\nRun the remaining parser test cases and commit.");
            writeFileSync(
              sentinelPath,
              JSON.stringify({ conversationId: "conv-phys-gen2", transcriptPath: tx2, usedTokens: 205_000, summaryFile }),
              "utf8",
            );
            return { exitCode: 1 };
          }
          // Gen #3 completes normally (no sentinel)
          return { exitCode: 0 };
        },
      });

      expect(code).toBe(0);
      expect(hcCalls).toBe(0); // Headless -p NEVER touches herdr!
      expect(calls.length).toBe(3);

      // Verify headless env vars injected properly
      expect(calls[0]?.env["AGY_FIXPACK_BYPASS"]).toBe("1");
      expect(calls[0]?.env["AGY_FIXPACK_HEADLESS_CAP"]).toBe("200000");
      expect(calls[0]?.env["AGY_FIXPACK_HEADLESS_WARN"]).toBeUndefined(); // soft "Wrap up" warning removed

      // Gen #2 received compact handoff prompt without --conversation
      expect(calls[1]?.cmd).not.toContain("--conversation");
      expect(calls[1]?.cmd).toContain("--model");
      const gen2PromptIdx = calls[1]!.cmd.indexOf("-p") + 1;
      const gen2Prompt = calls[1]!.cmd[gen2PromptIdx]!;
      expect(gen2Prompt).toContain("[AGY-FIXPACK HANDOFF Gen #2]");
      const handoffPathMatch = /read "([^"]+)" with read_file/i.exec(gen2Prompt);
      expect(handoffPathMatch?.[1]).toBeTruthy();
      const handoffBody = readFileSync(handoffPathMatch![1]!, "utf8");
      expect(handoffBody).toContain("Finish parser refactor.");
      expect(handoffBody).toContain("src/parser.ts");
      expect(handoffBody).toContain("# Original Task (verbatim)");
      expect(handoffBody.trimEnd().endsWith("Refactor parser cleanly")).toBe(true);

      // Conversation map updated so resuming by original logical ID resolves to latest physical ID!
      expect(resolveMappedConversationId(store.pluginDir, "conv-logical-1")).toBe("conv-phys-gen2");
      expect(readConversationMap(store.pluginDir).mappings["conv-logical-1"]?.generations).toContain("conv-phys-gen2");

      // Subsequent `--conversation conv-logical-1` transparently rewrites to `conv-phys-gen2`!
      const followUpCalls: string[][] = [];
      const code2 = await runAgyWrapper(["--conversation", "conv-logical-1", "-p", "Final check"], {
        env: {},
        cwd: dir,
        stateDir,
        isTTY: false,
        resolveRealAgy: () => "/usr/bin/agy",
        spawnInherit: async (cmd) => { followUpCalls.push(cmd); return { exitCode: 0 }; },
      });
      expect(code2).toBe(0);
      expect(followUpCalls[0]).toEqual(["/usr/bin/agy", "--conversation", "conv-phys-gen2", "-p", "Final check"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("Path 4 relays with the in-session summary when the model writes it and ends its turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-wrap-insession-"));
    try {
      const stateDir = join(dir, "state");
      const store = new AgyFixpackState(stateDir);
      store.updateConfig({ contextCap: 30_000 });
      const tx = join(dir, "tx.jsonl");
      writeFileSync(tx, JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Read the four modules" }) + "\n");
      const longTask = "Read the four modules and write REPORT.md. " + "Constraint ".repeat(120);
      const calls: Array<{ cmd: string[]; env: Record<string, string | undefined> }> = [];
      const code = await runAgyWrapper(["-p", longTask], {
        env: {},
        cwd: dir,
        stateDir,
        isTTY: false,
        resolveRealAgy: () => "/usr/bin/agy",
        spawnInherit: async (cmd, opts) => {
          calls.push({ cmd, env: opts.env });
          const sentinel = opts.env["AGY_FIXPACK_HEADLESS_SENTINEL"]!;
          if (calls.length === 1) {
            // PreInvocation step 1 wrote the request; the model wrote the summary and replied SUMMARY_WRITTEN (no step 2).
            const summaryFile = join(dir, ".agy-fixpack-summary-x.tmp.md");
            writeFileSync(summaryFile, "## Objective\nIN-SESSION-SUMMARY-MARKER " + "detail ".repeat(30));
            writeFileSync(`${sentinel}.summary-request.json`, JSON.stringify({ conversationId: "c1", transcriptPath: tx, usedTokens: 31_000, summaryFile }));
            return { exitCode: 0 };
          }
          return { exitCode: 0 };
        },
      });
      expect(code).toBe(0);
      expect(calls.length).toBe(2);
      const prompt = calls[1]!.cmd[calls[1]!.cmd.indexOf("-p") + 1]!;
      const handoffPath = /read "([^"]+)" with read_file/i.exec(prompt)![1]!;
      const body = readFileSync(handoffPath, "utf8");
      expect(body).toContain("IN-SESSION-SUMMARY-MARKER");
      expect(body).toContain("# Original Task (verbatim)");
      expect(body).toContain(longTask.trim()); // never truncated to 500 chars
      expect(prompt.length).toBeLessThan(600); // bootstrap stays short; the task lives in the handoff file
      expect(existsSync(join(dir, ".agy-fixpack-summary-x.tmp.md"))).toBe(false); // temp summary cleaned up
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
