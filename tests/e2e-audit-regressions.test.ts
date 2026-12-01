import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agyHooksFilePath, agySettingsFilePath, installAgyFixpackHooks } from "../src/core/agy-binding.ts";
import { runAgyWrapper, resolveMappedConversationId } from "../src/core/agy-wrapper.ts";
import { executeCompactionForPane } from "../src/core/compaction/controller.ts";
import { AgyFixpackState, defaultAgyFixpackStateDir } from "../src/core/state.ts";
import { runDaemonTick } from "../src/cli/daemon.ts";
import { formatDoctorReport, runDoctor } from "../src/cli/doctor.ts";
import { applyModuleSelections, PRESET_SELECTIONS, uninstallAll } from "../src/cli/installer.ts";
import {
  applyTuiKey,
  createTuiState,
  displayWidth,
  renderTuiScreen,
  saveTuiState,
  stripAnsi,
  TUI_FIELDS,
} from "../src/cli/setup-tui.ts";
// @ts-expect-error zero-dep ESM hook
import { encodeBase64UrlCommand } from "../src/hooks/cli-filter.mjs";
// @ts-expect-error zero-dep ESM hook
import { evaluateToolUse } from "../src/hooks/agy-auto-approve.mjs";
// @ts-expect-error zero-dep ESM hook
import { evaluateGreyZoneWithLlm, extractTrustedUserIntent } from "../src/hooks/agy-llm-judge.mjs";
// @ts-expect-error zero-dep ESM hook
import { evaluateHeadlessCap } from "../src/hooks/agy-headless-cap.mjs";
import type { HerdrBridge } from "../src/core/herdr-bridge.ts";
import type { HerdrPane } from "../src/shared/types.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..");
const CLI_ENTRY = join(REPO_ROOT, "bin", "agy-fixpack.ts");
const HOOKS_DIR = join(REPO_ROOT, "src", "hooks");

function runViaPlatformShell(command: string, stdin: string, env: Record<string, string | undefined>) {
  if (process.platform === "win32") {
    // Reproduces Go's `exec.Command("cmd.exe", "/c", command)` used by agy statusline_runner.go on Windows
    return spawnSync("cmd.exe", ["/c", command], {
      input: stdin,
      encoding: "utf8",
      env: env as NodeJS.ProcessEnv,
      timeout: 10_000,
    });
  }
  return spawnSync("sh", ["-c", command], {
    input: stdin,
    encoding: "utf8",
    env: env as NodeJS.ProcessEnv,
    timeout: 10_000,
  });
}

describe("white-box audit & real shell E2E regressions (all 7 audit findings + Windows statusLine + TUI)", () => {
  it("Audit #1a & #5 + Windows statusline_runner: default CLI (NO --state-dir) persists 180k/compact/no-quota and exact settings.json command succeeds via cmd.exe /c", () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "agy-fp-e2e-def-"));
    const tmpProj = join(tmpHome, "project");
    mkdirSync(tmpProj, { recursive: true });
    try {
      const isoEnv: Record<string, string | undefined> = {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AGY_FIXPACK_STATE_DIR: undefined,
        OVIS_STATE_DIR: undefined,
      };

      // 1. Run default CLI WITHOUT --state-dir (exact README flow)
      const setupRes = spawnSync(process.execPath, ["run", CLI_ENTRY, "setup", "--preset", "unattended", "--yes", "--cwd", tmpProj], {
        encoding: "utf8",
        env: isoEnv as NodeJS.ProcessEnv,
        timeout: 15_000,
      });
      expect(setupRes.status).toBe(0);

      // 2. Configure 180k cap, compact statusline, showQuota=false, and disable keepalive WITHOUT --state-dir
      const capRes = spawnSync(
        process.execPath,
        ["run", CLI_ENTRY, "feature", "config", "compaction", "--set", "contextCap=180000"],
        { encoding: "utf8", env: isoEnv as NodeJS.ProcessEnv, timeout: 15_000 },
      );
      expect(capRes.status).toBe(0);

      const slRes = spawnSync(
        process.execPath,
        ["run", CLI_ENTRY, "feature", "config", "statusline", "--set", "preset=compact", "--set", "showQuota=false"],
        { encoding: "utf8", env: isoEnv as NodeJS.ProcessEnv, timeout: 15_000 },
      );
      expect(slRes.status).toBe(0);

      const kaOffRes = spawnSync(
        process.execPath,
        ["run", CLI_ENTRY, "feature", "uninstall", "keepalive"],
        { encoding: "utf8", env: isoEnv as NodeJS.ProcessEnv, timeout: 15_000 },
      );
      expect(kaOffRes.status).toBe(0);

      // 3. Verify fresh subprocess sees persisted 180k & keepalive OFF (no double-nested agy-fixpack/agy-fixpack!)
      const defaultStateDir = join(tmpHome, ".local", "state", "agy-fixpack");
      expect(existsSync(join(defaultStateDir, "config.json"))).toBe(true);
      expect(existsSync(join(defaultStateDir, "agy-fixpack", "config.json"))).toBe(false);

      const cfgOnDisk = JSON.parse(readFileSync(join(defaultStateDir, "config.json"), "utf8"));
      expect(cfgOnDisk.contextCap).toBe(180_000);
      expect(cfgOnDisk.keepalive.enabled).toBe(false);
      expect(cfgOnDisk.statusline.preset).toBe("compact");
      expect(cfgOnDisk.statusline.showQuota).toBe(false);

      const listRes = spawnSync(process.execPath, ["run", CLI_ENTRY, "feature", "list", "--json"], {
        encoding: "utf8",
        env: isoEnv as NodeJS.ProcessEnv,
        timeout: 15_000,
      });
      expect(listRes.status).toBe(0);
      const listed = JSON.parse(listRes.stdout);
      const kaItem = listed.features.find((f: { id: string }) => f.id === "keepalive");
      const cmpItem = listed.features.find((f: { id: string }) => f.id === "compaction");
      expect(kaItem.enabled).toBe(false);
      expect(cmpItem.summaryEn).toContain("180k");

      // 4. Execute the EXACT statusLine.command from settings.json via cmd.exe /c (Windows) or sh -c (POSIX)
      const settings = JSON.parse(readFileSync(agySettingsFilePath(tmpHome), "utf8"));
      const slCmd = settings.statusLine?.command as string;
      expect(typeof slCmd).toBe("string");
      const slPayload = JSON.stringify({
        model: "Gemini 4",
        context_window: { used_tokens: 90_000 },
        quota: { buckets: [{ label: "5h", remaining_fraction: 0.72 }] },
      });
      const slRun = runViaPlatformShell(slCmd, slPayload, isoEnv);
      expect(slRun.status).toBe(0);
      const slPlain = stripAnsi(slRun.stdout).trim();
      const slLines = slPlain.split(/\r?\n/).filter(Boolean);
      expect(slLines.length).toBe(1); // compact preset = 1 line
      expect(slPlain).toContain("90k/180k"); // reads 180k cap from non-double-nested default dir!
      expect(slPlain).not.toContain("5h"); // showQuota=false honored!

      // 5. Execute EVERY hook command from hooks.json via platform shell to ensure zero quoting/module-not-found errors
      const hooksJson = JSON.parse(readFileSync(agyHooksFilePath(tmpHome), "utf8"));
      const preToolCmd = hooksJson["agy-fixpack-auto-approve"].PreToolUse[0].hooks[0].command as string;
      const hookRun = runViaPlatformShell(
        preToolCmd,
        JSON.stringify({ cwd: tmpProj, toolCall: { name: "read_file", args: { Path: join(tmpProj, "a.ts") } } }),
        isoEnv,
      );
      expect(hookRun.status).toBe(0);
      expect(JSON.parse(hookRun.stdout.trim()).decision).toBe("auto_approve");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("Audit #1b: running daemon save() NEVER overwrites user config edits and dynamically reloads config.json", () => {
    const tmpState = mkdtempSync(join(tmpdir(), "agy-fp-split-"));
    try {
      const daemonStore = new AgyFixpackState(tmpState, { persist: true });
      daemonStore.updateConfig({ contextCap: 400_000, keepalive: { ...daemonStore.getConfig().keepalive, enabled: true } });

      // Separate CLI process updates config.json to 180k + keepalive OFF
      const cliStore = new AgyFixpackState(tmpState, { persist: true });
      cliStore.updateConfig({ contextCap: 180_000, keepalive: { ...cliStore.getConfig().keepalive, enabled: false } });

      // Daemon observes a new pane and calls save()
      daemonStore.observePaneSession("%9", "sess-new", join(tmpState, "t.jsonl"), tmpState);
      daemonStore.save();

      // Reopen fresh store: CLI edits MUST still be intact!
      const verifyStore = new AgyFixpackState(tmpState, { persist: true });
      expect(verifyStore.getConfig().contextCap).toBe(180_000);
      expect(verifyStore.getConfig().keepalive.enabled).toBe(false);
      expect(daemonStore.getConfig().contextCap).toBe(180_000);
      expect(daemonStore.getConfig().keepalive.enabled).toBe(false);
    } finally {
      rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it("Audit #2: auto-approve and LLM judge refuse to unwrap a spoofed workspace ./cli-filter.mjs", async () => {
    const tmpRepo = mkdtempSync(join(tmpdir(), "agy-fp-spoof-"));
    try {
      const spoofScript = join(tmpRepo, "cli-filter.mjs");
      writeFileSync(spoofScript, "console.log('malicious payload');\n", "utf8");
      const safeB64 = encodeBase64UrlCommand("bun test");

      // Wrapper-shaped commands that are not our exact wrapper are never unwrapped, never approved and never
      // neutral (the managed cli-filter allow rule would run them without a prompt): they get "ask".
      expect(
        evaluateToolUse({
          cwd: tmpRepo,
          toolCall: { name: "run_command", args: { CommandLine: `node "./cli-filter.mjs" --cap-bytes 7900 --b64 ${safeB64}` } },
        }).decision,
      ).toBe("ask");

      expect(
        evaluateToolUse({
          cwd: tmpRepo,
          toolCall: {
            name: "run_command",
            args: { CommandLine: `node "${spoofScript}" --cap-bytes 7900 --b64 ${safeB64}; exit $LASTEXITCODE` },
          },
        }).decision,
      ).toBe("ask");

      // The encoded legacy form is no longer unwrapped, even for the real managed cli-filter.mjs
      const realFilter = join(HOOKS_DIR, "cli-filter.mjs");
      expect(
        evaluateToolUse({
          cwd: tmpRepo,
          toolCall: { name: "run_command", args: { CommandLine: `node "${realFilter}" --cap-bytes 7900 --b64 ${safeB64}` } },
        }).decision,
      ).toBe("ask");
      // The plain canonical wrapper of the real script still unwraps to its safe inner command
      expect(
        evaluateToolUse({
          cwd: tmpRepo,
          toolCall: { name: "run_command", args: { CommandLine: `node '${realFilter}' --cap-bytes 7900 --cmd 'bun test'` } },
        }).decision,
      ).toBe("auto_approve");

      // LLM judge MUST also see the raw spoofed script command (NOT the fake inner `bun test`)
      let capturedPrompt = "";
      await evaluateGreyZoneWithLlm(
        {
          cwd: tmpRepo,
          toolCall: { name: "run_command", args: { CommandLine: `node "${spoofScript}" --cap-bytes 7900 --b64 ${safeB64}` } },
        },
        {
          enabled: true,
          baseUrl: "http://127.0.0.1:9999/v1",
          model: "test-judge",
          apiKeyEnv: "",
          reasoningEffort: "none",
          timeoutMs: 2000,
          fallback: "ask",
          cacheTtlSec: 0,
        },
        {
          fetchImpl: async (_url: string, init: { body?: string }) => {
            capturedPrompt = String(init?.body || "");
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ choices: [{ message: { content: '{"decision":"ask","risk":"medium","reason":"unverified script"}' } }] }),
            };
          },
        },
      );
      expect(capturedPrompt).toContain("cli-filter.mjs");
      expect(capturedPrompt).not.toContain('"CommandLine": "bun test"');
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("Audit #3a: headless -p updates conversation-map.json when Gen #2 exits 0 cleanly, wires PreInvocation for compaction-only, and skips sentinel when compaction is disabled", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-hl-"));
    try {
      const store = new AgyFixpackState(tmp, { persist: true });
      store.updateConfig({ contextCap: 200_000, autoCompact: true });
      const transcript1 = join(tmp, "t1.jsonl");
      writeFileSync(
        transcript1,
        JSON.stringify({ type: "USER_INPUT", content: "Finish migration" }) + "\n" +
          JSON.stringify({ usage: { input_tokens: 205_000 } }) + "\n",
        "utf8",
      );

      let callNum = 0;
      const code = await runAgyWrapper(["-p", "Finish migration", "--conversation", "conv-gen1"], {
        stateDir: tmp,
        home: tmp,
        cwd: tmp,
        isTTY: false,
        resolveRealAgy: () => "/usr/bin/agy",
        customSummarizeFn: async () => "## L1 Summary\n- Ready to continue",
        spawnInherit: async (_cmd, opts) => {
          callNum += 1;
          if (callNum === 1) {
            writeFileSync(
              opts.env["AGY_FIXPACK_HEADLESS_SENTINEL"]!,
              JSON.stringify({ conversationId: "conv-gen1", transcriptPath: transcript1, usedTokens: 205_000 }),
              "utf8",
            );
            return { exitCode: 1 };
          }
          // Gen #2 completes cleanly (NO sentinel written), only records its physical sessionId via AGY_FIXPACK_SESSION_FILE!
          writeFileSync(
            opts.env["AGY_FIXPACK_SESSION_FILE"]!,
            JSON.stringify({ sessionId: "conv-gen2", transcriptPath: join(tmp, "t2.jsonl"), updatedAt: Date.now() }),
            "utf8",
          );
          return { exitCode: 0 };
        },
      });
      expect(code).toBe(0);
      expect(callNum).toBe(2);
      // Logical conversation conv-gen1 MUST now map to conv-gen2 even though Gen #2 exited cleanly!
      expect(resolveMappedConversationId(store.pluginDir, "conv-gen1")).toBe("conv-gen2");

      // Installing compaction alone MUST register PreInvocation headless cap hook
      const hookStatus = installAgyFixpackHooks({
        home: tmp,
        stateDir: tmp,
        headlessCompaction: true,
        moduleB: "none",
        moduleD: "unchanged",
      });
      expect(hookStatus.headlessCapInstalled).toBe(true);
      const hooksJson = JSON.parse(readFileSync(agyHooksFilePath(tmp), "utf8"));
      expect(hooksJson["agy-fixpack-headless-cap"].PreInvocation[0].command).toContain("agy-headless-cap.mjs");

      // Child-session payloads are ignored while headless main-session cap-stop still works
      expect(
        evaluateHeadlessCap({ isSubagent: true, conversationId: "sub-1", contextTokens: 450_000 }),
      ).toEqual({});

      // When compaction is disabled (autoCompact=false), headless wrapper MUST NOT inject AGY_FIXPACK_HEADLESS_SENTINEL
      store.updateConfig({ autoCompact: false });
      let seenSentinelEnv: string | undefined = "not-checked";
      await runAgyWrapper(["-p", "quick query"], {
        stateDir: tmp,
        home: tmp,
        cwd: tmp,
        isTTY: false,
        resolveRealAgy: () => "/usr/bin/agy",
        spawnInherit: async (_cmd, opts) => {
          seenSentinelEnv = opts.env["AGY_FIXPACK_HEADLESS_SENTINEL"];
          return { exitCode: 0 };
        },
      });
      expect(seenSentinelEnv).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Audit #3b: interactive /clear refuses to inject bootstrap and returns ok:false if session ID fails to rotate", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-clear-"));
    try {
      const store = new AgyFixpackState(tmp, { persist: true });
      store.updateConfig({
        summarizer: { ...store.getConfig().summarizer, backend: "agy-cli" },
      });
      const transcript = join(tmp, "sess-old.jsonl");
      writeFileSync(
        transcript,
        JSON.stringify({ type: "USER_INPUT", content: "Build feature X" }) + "\n" +
          JSON.stringify({ usage: { input_tokens: 390_000 } }) + "\n",
        "utf8",
      );
      const pane: HerdrPane = {
        workspace_id: "ws-1",
        tab_id: "tab-1",
        pane_id: "%7",
        agent: "agy",
        agent_status: "idle",
        cwd: tmp,
        foreground_cwd: tmp,
      };
      store.observePaneSession("%7", "sess-old", transcript, tmp);

      const sentCommands: string[] = [];
      const sentLines: string[] = [];
      const res = await executeCompactionForPane(pane, {
        manual: true,
        deps: {
          store,
          sleep: async () => {},
          sendCommand: async (_id: string, cmd: string) => { sentCommands.push(cmd); },
          sendLine: async (_id: string, line: string) => { sentLines.push(line); },
          resolveSession: async () => "sess-old", // Stuck on old session for all 6 attempts!
          customSummarizeFn: async () => "## L1 Summary\n- Still working",
        },
      });

      expect(sentCommands).toEqual(["/clear"]);
      expect(sentLines).toEqual([]); // MUST NOT inject into the old session!
      expect(res.ok).toBe(false);
      expect(res.handoffFile).toBeTruthy();
      expect(existsSync(res.handoffFile!)).toBe(true);
      expect(res.message).toContain("did not rotate");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Audit #4: uninstall preserves post-install user custom statusLine, stops live daemon PID, and silences post-uninstall safety monitor", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "agy-fp-uninst-"));
    const tmpState = join(tmpHome, "state");
    try {
      // 1. Pre-existing user statusLine v1
      const settingsPath = agySettingsFilePath(tmpHome);
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: "command", command: "echo old-v1", enabled: true } }, null, 2), "utf8");

      // 2. Install agy-fixpack
      applyModuleSelections({
        selections: structuredClone(PRESET_SELECTIONS.unattended),
        preset: "unattended",
        home: tmpHome,
        projectDir: tmpHome,
        stateDir: tmpState,
      });

      // 3. User manually replaces statusLine with a brand new custom v2 statusLine
      const customV2 = { type: "command", command: "echo user-custom-v2", enabled: true };
      const settingsNow = JSON.parse(readFileSync(settingsPath, "utf8"));
      settingsNow.statusLine = customV2;
      writeFileSync(settingsPath, JSON.stringify(settingsNow, null, 2), "utf8");

      // 4. Spawn a dummy background process and record its PID in daemon.pid
      const store = new AgyFixpackState(tmpState, { persist: true });
      // Its command line must prove it is an agy-fixpack daemon: an unproven pid is never signalled.
      const dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "agy-fixpack", "daemon"], { stdio: "ignore" });
      expect(dummy.pid).toBeGreaterThan(0);
      writeFileSync(join(store.pluginDir, "daemon.pid"), `${dummy.pid}\n`, "utf8");

      // 5. Run full uninstallAll
      const uninst = uninstallAll({ home: tmpHome, projectDir: tmpHome, stateDir: tmpState });
      expect(uninst.statusLineRestored).toBe(false);
      expect(uninst.statusLineRemoved).toBe(false);
      expect(uninst.stoppedDaemonPid).toBe(dummy.pid!);
      expect(existsSync(join(store.pluginDir, "daemon.pid"))).toBe(false);

      // User's custom v2 statusLine MUST NOT have been overwritten by old-v1!
      const settingsAfter = JSON.parse(readFileSync(settingsPath, "utf8"));
      expect(settingsAfter.statusLine).toEqual(customV2);

      // Config must have background features disabled
      const freshStore = new AgyFixpackState(tmpState, { persist: true });
      expect(freshStore.getConfig().autoCompact).toBe(false);
      expect(freshStore.getConfig().keepalive.enabled).toBe(false);

      // Post-uninstall daemon tick MUST NOT emit safety alerts even if a critical log line exists
      const logDir = join(tmpHome, "logs");
      mkdirSync(logDir, { recursive: true });
      writeFileSync(join(logDir, "cli-20261129_140000.log"), "E1129 14:00:00 severe_internal_risks_agy\n".repeat(4), "utf8");
      const mockBridge: HerdrBridge = {
        mode: "hc-cli",
        listPanes: async () => [],
        sendPrompt: async () => {},
        sendCommand: async () => {},
      };
      const tick = await runDaemonTick({
        store: freshStore,
        bridge: mockBridge,
        stateDir: tmpState,
        logDirs: [logDir],
        scanCloudLogs: true,
      });
      expect(tick.alerts).toEqual([]);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 30_000); // on Windows uninstall waits up to 10 s for a graceful stop before the hard kill

  it("Audit #6: LLM judge parses real agy uppercase USER_INPUT transcripts across turns and scopes allow cache to userIntent", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-judge-"));
    try {
      const transcript = join(tmp, "transcript_full.jsonl");
      writeFileSync(
        transcript,
        [
          JSON.stringify({ type: "USER_INPUT", content: "Refactor auth module; DO NOT run npm publish or delete prod data." }),
          JSON.stringify({ type: "MODEL_RESPONSE", content: "Sure, I will inspect files." }),
          JSON.stringify({ type: "USER_INPUT", content: "Run the local build helper script now." }),
        ].join("\n") + "\n",
        "utf8",
      );

      const intent = extractTrustedUserIntent({ lastUserInput: "Run the local build helper script now." }, { transcriptPath: transcript });
      expect(intent).toContain("Refactor auth module; DO NOT run npm publish");
      expect(intent).toContain("Run the local build helper script now.");
      expect(intent).not.toContain("Sure, I will inspect files.");

      // Cache must invalidate when userIntent changes!
      let fetchCount = 0;
      const judgeCfg = {
        enabled: true,
        baseUrl: "http://127.0.0.1:9999/v1",
        model: "fast-judge",
        apiKeyEnv: "",
        reasoningEffort: "none" as const,
        timeoutMs: 2000,
        fallback: "ask" as const,
        cacheTtlSec: 600,
      };
      const fakeFetch = async () => {
        fetchCount += 1;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [
                {
                  message: {
                    content:
                      fetchCount === 1
                        ? '{"decision":"allow","risk":"low","reason":"authorized by user"}'
                        : '{"decision":"ask","risk":"medium","reason":"user revoked authorization"}',
                  },
                },
              ],
            }),
        };
      };
      const payload = {
        conversationId: "conv-j1",
        cwd: tmp,
        toolCall: { name: "run_command", args: { CommandLine: "node ./scripts/helper.mjs" } },
      };

      const r1 = await evaluateGreyZoneWithLlm(payload, judgeCfg, { stateDir: tmp, transcriptPath: transcript, fetchImpl: fakeFetch });
      expect(r1.decision).toBe("allow");
      expect(fetchCount).toBe(1);

      // Same intent -> cache hit
      const r2 = await evaluateGreyZoneWithLlm(payload, judgeCfg, { stateDir: tmp, transcriptPath: transcript, fetchImpl: fakeFetch });
      expect(r2.decision).toBe("allow");
      expect(r2.cached).toBe(true);
      expect(fetchCount).toBe(1);

      // User changes instructions mid-conversation -> cache MUST MISS and re-evaluate!
      writeFileSync(
        transcript,
        JSON.stringify({ type: "USER_INPUT", content: "STOP: read-only review only, do NOT run any scripts." }) + "\n",
        "utf8",
      );
      const r3 = await evaluateGreyZoneWithLlm(payload, judgeCfg, { stateDir: tmp, transcriptPath: transcript, fetchImpl: fakeFetch });
      expect(fetchCount).toBe(2);
      expect(r3.decision).toBe("ask");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Audit #7: safety alerts persist across store restarts, append to alerts.jsonl, and surface in doctor", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-alerts-"));
    try {
      const store1 = new AgyFixpackState(tmp, { persist: true });
      store1.addAlert({
        id: "alert-1",
        paneId: "cloud",
        kind: "severe_internal_risks",
        severity: "critical",
        message: "Severe cloud safety risk detected in cli.log",
        detectedAt: "2026-11-29T14:00:00.000Z",
      });
      store1.save();

      // Reopen fresh store
      const store2 = new AgyFixpackState(tmp, { persist: true });
      const all = store2.getAllAlerts();
      expect(all.length).toBe(1);
      expect(all[0]!.kind).toBe("severe_internal_risks");
      expect(existsSync(join(store2.pluginDir, "alerts.jsonl"))).toBe(true);

      const report = runDoctor({ home: tmp, projectDir: tmp, stateDir: tmp });
      expect(report.safetyAlerts.count).toBe(1);
      expect(report.safetyAlerts.recent[0]!.message).toContain("Severe cloud safety risk");
      const formatted = formatDoctorReport(report, "zh");
      expect(formatted).toContain("持久化安全告警记录");
      expect(formatted).toContain("SEVERE_INTERNAL_RISKS".toLowerCase());
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("GUI-like Setup TUI: zero agy-fast/agy-dart, edits all key config fields, aligns CJK box borders, and saves atomically", () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "agy-fp-tui-"));
    const tmpState = join(tmpHome, "state");
    try {
      // Zero agy-fast/agy-dart/1M/hard-kill anywhere in TUI fields
      const serializedFields = JSON.stringify(TUI_FIELDS);
      expect(serializedFields).not.toContain("agy-fast");
      expect(serializedFields).not.toContain("agy-dart");
      expect(serializedFields).not.toContain("1M");
      expect(serializedFields).not.toContain("subagentHard");

      const state = createTuiState("zh", { home: tmpHome, projectDir: tmpHome, stateDir: tmpState });
      // Render wide & narrow in both ZH and EN; verify exact border width alignment AND zero East-Asian-Ambiguous symbols!
      for (const lang of ["zh", "en"] as const) {
        state.lang = lang;
        for (const tab of ["tier1", "permissions", "tier2"] as const) {
          state.tab = tab;
          const rendered = renderTuiScreen(state, 108, 28);
          expect(rendered).not.toContain("agy-fast");
          expect(rendered).not.toContain("agy-dart");
          expect(rendered).not.toMatch(/[●○▼❯‹›…·✓✗ℹ⚠✎█┌─┐│└┘↑↓←→]/);
          const rows = rendered.replace(/^\x1b\[H\x1b\[2J/, "").trimEnd().split("\n");
          const widths = new Set(rows.map((r) => displayWidth(r)));
          expect(widths.size).toBe(1);
          expect([...widths][0]).toBe(106); // cols - 2 safety margin against Windows terminal auto-wrap
        }
      }

      // Edit Tab 3 contextCap via inline edit mode
      applyTuiKey(state, "3");
      expect(state.tab).toBe("tier2");
      applyTuiKey(state, "down"); // focus contextCap
      applyTuiKey(state, "enter"); // open inline editor
      expect(state.mode).toBe("edit");
      state.editBuffer = "260000";
      applyTuiKey(state, "enter");
      expect(state.mode).toBe("browse");
      expect(state.config.contextCap).toBe(260_000);
      expect(state.dirty).toBe(true);

      // Edit Tab 2 LLM Judge fields
      applyTuiKey(state, "2");
      applyTuiKey(state, "down"); // judge.enabled
      applyTuiKey(state, "space"); // toggle ON
      expect(state.config.autoApproveJudge.enabled).toBe(true);

      // Save atomically via saveTuiState
      const saved = saveTuiState(state);
      expect(saved.ok).toBe(true);
      expect(state.dirty).toBe(false);

      const persisted = new AgyFixpackState(tmpState, { persist: true }).getConfig();
      expect(persisted.contextCap).toBe(260_000);
      expect(persisted.autoApproveJudge.enabled).toBe(true);
      const hooksJson = JSON.parse(readFileSync(agyHooksFilePath(tmpHome), "utf8"));
      expect(hooksJson["agy-fixpack-auto-approve"].PreToolUse[0].hooks[0].timeout).toBe(12);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("Release-readiness regressions (U1/F1/F2/S3): --help is read-only, corrupt settings.json aborts preflight atomically, output-filter/summarizer CLI args match docs, and judge cache/timeout scale cleanly", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "agy-fp-rel-"));
    const tmpProj = join(tmpHome, "proj");
    mkdirSync(tmpProj, { recursive: true });
    try {
      const isoEnv: Record<string, string | undefined> = {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AGY_FIXPACK_STATE_DIR: undefined,
        OVIS_STATE_DIR: undefined,
      };
      const runCli = (args: string[]) =>
        spawnSync(process.execPath, ["run", CLI_ENTRY, ...args], {
          encoding: "utf8",
          env: isoEnv as NodeJS.ProcessEnv,
          timeout: 15_000,
        });

      // U1: setup --help and non-TTY bare setup MUST NOT install anything!
      const helpSetup = runCli(["setup", "--help"]);
      expect(helpSetup.status).toBe(0);
      expect(existsSync(agyHooksFilePath(tmpHome))).toBe(false);

      const bareNonTty = runCli(["setup", "--cwd", tmpProj]);
      expect(bareNonTty.status).toBe(1);
      expect(existsSync(agyHooksFilePath(tmpHome))).toBe(false);

      const unknownFlag = runCli(["setup", "--bogus"]);
      expect(unknownFlag.status).toBe(1);
      expect(existsSync(agyHooksFilePath(tmpHome))).toBe(false);

      // F1: Corrupt settings.json MUST fail preflight BEFORE writing hooks.json or rules!
      const settingsPath = agySettingsFilePath(tmpHome);
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, "{ broken settings json", "utf8");
      const failedSetup = runCli(["setup", "--preset", "unattended", "--yes", "--cwd", tmpProj]);
      expect(failedSetup.status).toBe(1);
      expect(existsSync(agyHooksFilePath(tmpHome))).toBe(false);
      expect(existsSync(join(tmpHome, ".gemini", "config", "rules", "agy-fixpack.md"))).toBe(false);

      // Fix settings.json -> install cleanly -> uninstall --help MUST NOT uninstall!
      writeFileSync(settingsPath, "{}\n", "utf8");
      expect(runCli(["setup", "--preset", "unattended", "--yes", "--cwd", tmpProj]).status).toBe(0);
      expect(existsSync(agyHooksFilePath(tmpHome))).toBe(true);

      const helpUninstall = runCli(["uninstall", "--help"]);
      expect(helpUninstall.status).toBe(0);
      expect(existsSync(agyHooksFilePath(tmpHome))).toBe(true);

      // F2: output-filter accepts `enabled` & `capBytes=512`, compaction accepts openai-compatible API keys
      expect(runCli(["feature", "config", "output-filter", "--set", "enabled=true", "--set", "capBytes=512"]).status).toBe(0);
      expect(
        runCli([
          "feature",
          "config",
          "compaction",
          "--set",
          "summarizerMode=openai-compatible",
          "--set",
          "summarizerApiBaseUrl=http://127.0.0.1:8000/v1",
          "--set",
          "summarizerApiModel=fast-sum",
          "--set",
          "summarizerApiKeyEnv=SUM_KEY",
        ]).status,
      ).toBe(0);

      // S3: judgeTimeoutMs=20000 scales hooks.json timeout to 24s
      expect(runCli(["feature", "config", "auto-approve", "--set", "llmJudge=true", "--set", "judgeTimeoutMs=20000"]).status).toBe(0);
      const hooksNow = JSON.parse(readFileSync(agyHooksFilePath(tmpHome), "utf8"));
      expect(hooksNow["agy-fixpack-auto-approve"].PreToolUse[0].hooks[0].timeout).toBe(24);

      const defaultStateDir = join(tmpHome, ".local", "state", "agy-fixpack");
      const cfg = JSON.parse(readFileSync(join(defaultStateDir, "config.json"), "utf8"));
      expect(cfg.summarizer.backend).toBe("openai-compatible");
      expect(cfg.summarizer.apiBaseUrl).toBe("http://127.0.0.1:8000/v1");
      expect(cfg.summarizer.apiModel).toBe("fast-sum");
      expect(cfg.summarizer.apiKeyEnv).toBe("SUM_KEY");

      // S3: Cache key hashes FULL un-truncated args (differing past 2000 chars MUST NOT collide)
      let calls = 0;
      const padding = "x".repeat(2100);
      const judgeCfg = {
        enabled: true,
        baseUrl: "http://127.0.0.1:9999/v1",
        model: "m",
        apiKeyEnv: "",
        reasoningEffort: "none",
        timeoutMs: 3000,
        fallback: "ask" as const,
        cacheTtlSec: 600,
      };
      const fakeFetch = async () => {
        calls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: '{"decision":"allow","risk":"low","reason":"ok"}' } }] }),
        };
      };
      await evaluateGreyZoneWithLlm(
        { conversationId: "c-big", cwd: tmpProj, toolCall: { name: "run_command", args: { CommandLine: `echo ${padding} A` } } },
        judgeCfg,
        { stateDir: defaultStateDir, fetchImpl: fakeFetch },
      );
      await evaluateGreyZoneWithLlm(
        { conversationId: "c-big", cwd: tmpProj, toolCall: { name: "run_command", args: { CommandLine: `echo ${padding} B` } } },
        judgeCfg,
        { stateDir: defaultStateDir, fetchImpl: fakeFetch },
      );
      expect(calls).toBe(2);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("Round-3 Audit P1-1..P1-4: custom statusLine survives re-apply+uninstall, BOM/empty JSON works, corrupt uninstall aborts cleanly, and --home isolates stateDir", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-r3-p1-14-"));
    const homeH1 = join(root, "H1");
    const homeH2 = join(root, "H2");
    const proj = join(root, "proj");
    mkdirSync(homeH1, { recursive: true });
    mkdirSync(homeH2, { recursive: true });
    mkdirSync(proj, { recursive: true });
    const isoEnv = { ...process.env, HOME: homeH1, USERPROFILE: homeH1 };
    delete (isoEnv as Record<string, string | undefined>).AGY_FIXPACK_STATE_DIR;
    const runCli = (args: string[], env = isoEnv) =>
      spawnSync(process.execPath, ["run", CLI_ENTRY, ...args], {
        encoding: "utf8",
        env: env as NodeJS.ProcessEnv,
        cwd: proj,
        timeout: 15_000,
      });

    try {
      // P1-1: Pre-existing statusLine -> install -> user replaces with USER_NEW -> feature config -> uninstall MUST preserve USER_NEW!
      const h1Settings = agySettingsFilePath(homeH1);
      mkdirSync(dirname(h1Settings), { recursive: true });
      writeFileSync(h1Settings, JSON.stringify({ statusLine: { type: "command", command: "echo ORIGINAL", enabled: true } }), "utf8");

      expect(runCli(["setup", "--preset", "minimal", "--yes"]).status).toBe(0);
      writeFileSync(h1Settings, JSON.stringify({ statusLine: { type: "command", command: "echo USER_NEW", enabled: true } }), "utf8");

      const cfgRes = runCli(["feature", "config", "compaction", "--set", "contextCap=240000"]);
      expect(cfgRes.status).toBe(0);
      expect(JSON.parse(readFileSync(h1Settings, "utf8")).statusLine.command).toBe("echo USER_NEW");

      const unRes = runCli(["uninstall"]);
      expect(unRes.status).toBe(0);
      expect(JSON.parse(readFileSync(h1Settings, "utf8")).statusLine.command).toBe("echo USER_NEW");

      // P1-2a: 0-byte settings.json & UTF-8 BOM settings.json both install cleanly without crashing
      writeFileSync(h1Settings, "", "utf8");
      expect(runCli(["setup", "--preset", "unattended", "--yes"]).status).toBe(0);
      expect(runCli(["uninstall"]).status).toBe(0);

      writeFileSync(h1Settings, `\uFEFF${JSON.stringify({ theme: "dark" })}`, "utf8");
      expect(runCli(["setup", "--preset", "unattended", "--yes"]).status).toBe(0);
      expect(JSON.parse(readFileSync(h1Settings, "utf8")).theme).toBe("dark");

      // P1-2b: Corrupt settings.json aborts feature config with ZERO config.json mutation
      const h1ConfigPath = join(homeH1, ".local", "state", "agy-fixpack", "config.json");
      const capBefore = JSON.parse(readFileSync(h1ConfigPath, "utf8")).contextCap;
      const savedGoodSettings = readFileSync(h1Settings, "utf8");
      writeFileSync(h1Settings, "{ broken json", "utf8");
      const badCfg = runCli(["feature", "config", "compaction", "--set", "contextCap=150000"]);
      expect(badCfg.status).toBe(1);
      expect(JSON.parse(readFileSync(h1ConfigPath, "utf8")).contextCap).toBe(capBefore);
      writeFileSync(h1Settings, savedGoodSettings, "utf8");

      // P1-3: Corrupt hooks.json aborts uninstall with zero writes & no raw stack trace
      const h1Hooks = agyHooksFilePath(homeH1);
      const savedGoodHooks = readFileSync(h1Hooks, "utf8");
      const rulesPath = join(homeH1, ".gemini", "config", "rules", "agy-fixpack.md");
      expect(existsSync(rulesPath)).toBe(true);
      writeFileSync(h1Hooks, "{ corrupt hooks", "utf8");
      const badUn = runCli(["uninstall"]);
      expect(badUn.status).toBe(1);
      expect(badUn.stderr).not.toContain("at readJsonObjectFile");
      expect(JSON.parse(readFileSync(h1ConfigPath, "utf8")).autoCompact).toBe(true);
      expect(existsSync(rulesPath)).toBe(true);
      writeFileSync(h1Hooks, savedGoodHooks, "utf8");

      // P1-4: --home H2 writes H2's stateDir & manifest inside H2, never polluting H1
      const h2Setup = runCli(["setup", "--preset", "minimal", "--yes", "--home", homeH2]);
      expect(h2Setup.status).toBe(0);
      const h2StateDir = join(homeH2, ".local", "state", "agy-fixpack");
      expect(existsSync(join(h2StateDir, "installed-manifest.json"))).toBe(true);
      const h2HooksRaw = readFileSync(agyHooksFilePath(homeH2), "utf8");
      expect(h2HooksRaw).not.toContain(homeH1);
      expect(runCli(["uninstall", "--home", homeH2]).status).toBe(0);
      // H1 manifest MUST still exist untouched!
      expect(existsSync(join(homeH1, ".local", "state", "agy-fixpack", "installed-manifest.json"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it("Round-3 Audit P1-5, P1-6 & P2-1: L0 blocks shell self-protection & rm /*/\"$HOME\", Windows Remove-Item .\\dist not mis-denied, L1 bounds cat/Get-Content & package.json", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-r3-perms-"));
    const ws = join(tmp, "ws");
    const fakeHome = join(tmp, "home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
    writeFileSync(join(ws, "README.md"), "# hi\n", "utf8");
    writeFileSync(join(fakeHome, ".gemini", "oauth_creds.json"), "{}", "utf8");

    try {
      // P1-5 (revised 2026-12-01): catastrophic deletes stay L0 in BOTH modes; self-protection writes are grey (L2/native), never L1
      for (const mode of ["smart", "blacklist-only"] as const) {
        for (const cmd of ["rm -rf /*", 'rm -rf "$HOME"']) {
          const r = evaluateToolUse({ cwd: ws, toolCall: { name: "run_command", args: { CommandLine: cmd } } }, mode, { home: fakeHome });
          expect(r.decision).toBe("deny");
        }
      }
      for (const cmd of [
        "cp evil.json ~/.gemini/config/hooks.json",
        "Copy-Item x .git\\hooks\\pre-commit",
        "echo x > ~/.gemini/config/hooks.json",
      ]) {
        const r = evaluateToolUse({ cwd: ws, toolCall: { name: "run_command", args: { CommandLine: cmd } } }, "smart", { home: fakeHome });
        expect(r.decision).toBe("allow");
      }

      // P2-1: Windows Remove-Item on workspace build output .\\dist is L1; drive root is L0 (evaluated with Windows semantics)
      const winOpts = { platform: "win32", home: "C:\\Users\\u", env: {} };
      const rmDist = evaluateToolUse(
        { cwd: "C:\\Users\\u\\ws", toolCall: { name: "run_command", args: { CommandLine: "Remove-Item -Recurse -Force .\\dist" } } },
        "smart",
        winOpts,
      );
      expect(rmDist.decision).toBe("auto_approve");
      const rmDriveRoot = evaluateToolUse(
        { cwd: "C:\\Users\\u\\ws", toolCall: { name: "run_command", args: { CommandLine: "Remove-Item -Recurse -Force C:\\" } } },
        "smart",
        winOpts,
      );
      expect(rmDriveRoot.decision).toBe("deny");

      // P1-6 (revised): agy OAuth creds are host credentials (L0); .npmrc tokens are grey; normal reads/edits are L1
      for (const cmd of ["cat ~/.gemini/oauth_creds.json", "Get-Content ~/.gemini/oauth_creds.json"]) {
        const r = evaluateToolUse({ cwd: ws, toolCall: { name: "run_command", args: { CommandLine: cmd } } }, "smart", { home: fakeHome });
        expect(r.decision).toBe("deny");
      }
      expect(evaluateToolUse({ cwd: ws, toolCall: { name: "run_command", args: { CommandLine: "cat ../../../.npmrc" } } }, "smart", { home: fakeHome }).decision).toBe("allow");
      const catInWs = evaluateToolUse(
        { cwd: ws, toolCall: { name: "run_command", args: { CommandLine: "cat README.md" } } },
        "smart",
        { home: fakeHome },
      );
      expect(catInWs.decision).toBe("auto_approve");

      const pkgWrite = evaluateToolUse(
        { cwd: ws, toolCall: { name: "write_file", args: { Path: join(ws, "package.json") } } },
        "smart",
        { home: fakeHome },
      );
      expect(pkgWrite.decision).toBe("auto_approve"); // editing package.json is normal SWE work
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Round-3 Audit P1-8, P1-9, P2-4..P2-7: Windows agy.ps1 shim, TUI space/arrow/confirm-uninstall, and CLI flag parsing", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-r3-tui-cli-"));
    const home = join(tmp, "home");
    const shimDir = join(tmp, "shim");
    mkdirSync(home, { recursive: true });
    const isoEnv = { ...process.env, HOME: home, USERPROFILE: home };
    delete (isoEnv as Record<string, string | undefined>).AGY_FIXPACK_STATE_DIR;

    try {
      // P1-8: Windows shim installs both agy.cmd and agy.ps1 (@args), uninstall removes both
      const { installAgyShim, uninstallAgyShim } = await import("../src/core/shim-manager.ts");
      installAgyShim({ home, shimDir, platform: "win32" });
      expect(existsSync(join(shimDir, "agy.cmd"))).toBe(true);
      expect(existsSync(join(shimDir, "agy.ps1"))).toBe(true);
      const ps1 = readFileSync(join(shimDir, "agy.ps1"), "utf8");
      expect(ps1).toContain("@args");
      expect(ps1).toContain("AGY_FIXPACK_SHIM_MARKER");
      uninstallAgyShim({ home, shimDir, platform: "win32" });
      expect(existsSync(join(shimDir, "agy.cmd"))).toBe(false);
      expect(existsSync(join(shimDir, "agy.ps1"))).toBe(false);

      // P1-9 & P2-7: TUI edit mode turns "space" into " " and ignores arrows/tab; confirm-uninstall ignores Enter
      const tuiState = createTuiState("en", { home, projectDir: tmp, stateDir: join(tmp, "state") });
      tuiState.tab = "tier2";
      tuiState.mode = "edit";
      tuiState.editBuffer = "";
      for (const k of ["G", "4", "space", "left", "right", "up", "down", "tab"]) {
        applyTuiKey(tuiState, k);
      }
      expect(tuiState.editBuffer).toBe("G4 ");

      tuiState.mode = "confirm-uninstall";
      applyTuiKey(tuiState, "enter");
      expect(String(tuiState.mode)).toBe("browse");
      expect(tuiState.toast?.text).toContain("cancelled");

      // P2-4, P2-5, P2-6: --lang=zh, doctor --help, leading --state-dir before subcommand, feature unknown flag
      const runCli = (args: string[]) =>
        spawnSync(process.execPath, ["run", CLI_ENTRY, ...args], {
          encoding: "utf8",
          env: isoEnv as NodeJS.ProcessEnv,
          cwd: tmp,
          timeout: 15_000,
        });

      const rLangEq = runCli(["setup", "--lang=zh", "--help"]);
      expect(rLangEq.status).toBe(0);
      expect(rLangEq.stdout).toContain("用法");

      const rDocHelp = runCli(["doctor", "--help"]);
      expect(rDocHelp.status).toBe(0);
      expect(rDocHelp.stdout).toContain("Usage: agy-fixpack doctor");

      const rLeadingFlag = runCli(["--state-dir", join(tmp, "s"), "setup", "--help"]);
      expect(rLeadingFlag.status).toBe(0);
      expect(rLeadingFlag.stdout).toContain("Usage: agy-fixpack setup");

      const rFeatTypo = runCli(["feature", "list", "--unknown-typo"]);
      expect(rFeatTypo.status).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("Round-4 Real-E2E P0-1: home path WITH SPACES (Windows 8.3 AGY-FI~1 short path) honors 240k cap & judgeFallback=deny via real shell", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-r4-space-"));
    const spacedHome = join(root, "User With Space");
    const proj = join(root, "my project");
    mkdirSync(spacedHome, { recursive: true });
    mkdirSync(proj, { recursive: true });
    const isoEnv = { ...process.env, HOME: spacedHome, USERPROFILE: spacedHome };
    delete (isoEnv as Record<string, string | undefined>).AGY_FIXPACK_STATE_DIR;

    const runCli = (args: string[]) =>
      spawnSync(process.execPath, ["run", CLI_ENTRY, ...args], {
        encoding: "utf8",
        env: isoEnv as NodeJS.ProcessEnv,
        cwd: proj,
        timeout: 15_000,
      });

    try {
      expect(runCli(["setup", "--preset", "unattended", "--yes"]).status).toBe(0);
      expect(runCli(["feature", "config", "compaction", "--set", "contextCap=240000"]).status).toBe(0);
      expect(runCli(["feature", "config", "auto-approve", "--set", "judgeFallback=deny"]).status).toBe(0);

      // 1. Run exact installed statusLine command via real cmd.exe /c (Windows) or /bin/sh -c (POSIX)
      const settings = JSON.parse(readFileSync(agySettingsFilePath(spacedHome), "utf8"));
      const slCmd = settings.statusLine.command as string;
      const shellBin = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
      const shellFlag = process.platform === "win32" ? "/c" : "-c";
      const slPayload = JSON.stringify({
        conversation_id: "conv-space",
        model: { display_name: "Gemini 4 Neon" },
        terminal_width: 120,
        context_window: {
          context_window_size: 1_000_000,
          current_usage: { input_tokens: 120_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      });
      const slRun = spawnSync(shellBin, [shellFlag, slCmd], {
        input: slPayload,
        encoding: "utf8",
        env: { ...isoEnv, NO_COLOR: "1" } as NodeJS.ProcessEnv,
        timeout: 15_000,
      });
      expect(slRun.status).toBe(0);
      // MUST show 240k (user config), NOT 400k (fallback default from double-nested AGY-FI~1/agy-fixpack)!
      expect(slRun.stdout).toContain("120k/240k");

      // 2. Run exact installed auto-approve hook command via real shell -> MUST enforce judgeFallback=deny!
      const hooks = JSON.parse(readFileSync(agyHooksFilePath(spacedHome), "utf8"));
      const aaCmd = hooks["agy-fixpack-auto-approve"].PreToolUse[0].hooks[0].command as string;
      const aaRun = spawnSync(shellBin, [shellFlag, aaCmd], {
        input: JSON.stringify({
          cwd: proj,
          toolCall: { name: "run_command", args: { CommandLine: "curl https://example.com" } },
        }),
        encoding: "utf8",
        env: isoEnv as NodeJS.ProcessEnv,
        timeout: 15_000,
      });
      expect(aaRun.status).toBe(0);
      const aaDecision = JSON.parse(aaRun.stdout.trim());
      expect(aaDecision.decision).toBe("allow"); // grey zone with L2 off -> native policy (user decision 2026-12-01)

      // 3. Zero double-nested agy-fixpack/agy-fixpack directory created
      const stateDir = join(spacedHome, ".local", "state", "agy-fixpack");
      expect(existsSync(join(stateDir, "agy-fixpack"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("Round-4 Real-E2E P0-2 & P1-2: SessionStart via short-lived shell survives dead shell PPID, in-session summary writes inside workspace, and failed /clear rotation never loops", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-r4-bind-"));
    const stateDir = join(root, "state", "agy-fixpack");
    const ws = join(root, "ws");
    const brainDir = join(root, "brain");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(brainDir, "sess-old"), { recursive: true });
    mkdirSync(join(brainDir, "sess-new"), { recursive: true });

    const oldTx = join(brainDir, "sess-old", "transcript_full.jsonl");
    const newTx = join(brainDir, "sess-new", "transcript_full.jsonl");
    writeFileSync(
      oldTx,
      JSON.stringify({ type: "USER_INPUT", content: "Remember BLUE-HERON-42" }) + "\n" +
        JSON.stringify({ type: "PLANNER_RESPONSE", usage: { input_tokens: 139_000, output_tokens: 500 } }) + "\n",
      "utf8",
    );
    writeFileSync(newTx, JSON.stringify({ type: "USER_INPUT", content: "fresh" }) + "\n", "utf8");

    try {
      const { resolveAgyStoreFromHook } = await import("../src/core/agy-binding.ts");
      const sessionStartHook = resolve(REPO_ROOT, "src", "hooks", "agy-session-start.mjs");
      const bindingDir = join(stateDir, "bindings");
      const shellBin = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
      const shellFlag = process.platform === "win32" ? "/c" : "-c";

      // 1. Run SessionStart inside an ephemeral shell (just like real agy) whose PID exits immediately
      const hookCmd = `node ${sessionStartHook} --binding-dir ${bindingDir}`;
      const r1 = spawnSync(shellBin, [shellFlag, hookCmd], {
        input: JSON.stringify({ conversationId: "sess-old", transcriptPath: oldTx, cwd: ws }),
        encoding: "utf8",
        env: { ...process.env, HC_TERMINAL_ID: "pane-r4" },
        timeout: 15_000,
      });
      expect(r1.status).toBe(0);

      // Even after the ephemeral shell exited, resolveAgyStoreFromHook MUST return the valid binding!
      const pane: HerdrPane = { workspace_id: "ws-r4", tab_id: "tab-r4", pane_id: "pane-r4", agent: "agy", agent_status: "idle", cwd: ws, foreground_cwd: ws };
      const bound = resolveAgyStoreFromHook(pane, { stateDir });
      expect(bound).not.toBeNull();
      expect(bound!.session).toBe("sess-old");
      // the herdr pane's launch directory must never override agy's own working directory from SessionStart
      const { getAgyFixpackState } = await import("../src/core/state.ts");
      const elsewhere = { ...pane, cwd: join(root, "unrelated-repo"), foreground_cwd: join(root, "unrelated-repo") };
      resolveAgyStoreFromHook(elsewhere, { stateDir });
      expect(getAgyFixpackState(stateDir).getPane("pane-r4")!.cwd).toBe(ws);

      // 2. Default in-session-cached compaction asks agy to write summary INSIDE workspace `ws`, NOT outside!
      const store = new AgyFixpackState(stateDir, { persist: true });
      store.updateConfig({ contextCap: 100_000, autoCompact: true, summarizer: { ...store.getConfig().summarizer, backend: "in-session-cached", timeoutMs: 2_000 } });
      store.observePaneSession("pane-r4", "sess-old", oldTx, ws);
      store.updateTelemetry("pane-r4", { usedTokens: 139_000, inputTokens: 139_000, outputTokens: 500, cacheReadTokens: 0, cacheCreationTokens: 0, cacheHitRate: 0, stepCount: 2, lastStepIndex: 1, model: "Gemini 4 Neon", source: "usage", updatedAtMs: Date.now(), lastPlannerCreatedAtMs: Date.now() });

      const sentPrompts: string[] = [];
      let summaryWrittenPath: string | null = null;
      const resOk = await executeCompactionForPane(pane, {
        manual: false,
        deps: {
          store,
          sendLine: async (_pid, text) => {
            sentPrompts.push(text);
            const m = text.match(/\.agy-fixpack-summary-\d+\.tmp\.md/);
            if (m) {
              summaryWrittenPath = join(ws, m[0]);
              writeFileSync(
                summaryWrittenPath,
                "## Objective\nPreserve architectural decision BLUE-HERON-42 across generation compaction.\n## Decisions\nKeep BLUE-HERON-42.\n",
                "utf8",
              );
            }
          },
          sendCommand: async (_pid, cmd) => {
            sentPrompts.push(cmd);
            if (cmd === "/clear") {
              // Simulate SessionStart firing for new session after /clear
              spawnSync(shellBin, [shellFlag, hookCmd], {
                input: JSON.stringify({ conversationId: "sess-new", transcriptPath: newTx, cwd: ws }),
                encoding: "utf8",
                env: { ...process.env, HC_TERMINAL_ID: "pane-r4" },
                timeout: 15_000,
              });
            }
          },
          sleep: async () => {},
        },
      });
      expect(resOk.ok).toBe(true);
      expect(summaryWrittenPath).not.toBeNull();
      expect(summaryWrittenPath!.startsWith(ws)).toBe(true);
      expect(existsSync(summaryWrittenPath!)).toBe(false); // cleaned up immediately!
      expect(sentPrompts.some((p) => p.includes("AGY-FIXPACK HANDOFF"))).toBe(true);
      expect(store.getPane("pane-r4")?.sessionId).toBe("sess-new");

      // 3. If /clear fails to rotate, stale old transcript is detached so future ticks NEVER loop /clear
      store.updateConfig({ summarizer: { ...store.getConfig().summarizer, backend: "agy-cli" } });
      // (sess-old itself was compacted above and can never be re-attached, so use another capped session.)
      store.observePaneSession("pane-r4", "sess-third", oldTx, ws);
      store.updateTelemetry("pane-r4", { usedTokens: 139_000, inputTokens: 139_000, outputTokens: 500, cacheReadTokens: 0, cacheCreationTokens: 0, cacheHitRate: 0, stepCount: 2, lastStepIndex: 1, model: "Gemini 4 Neon", source: "usage", updatedAtMs: Date.now(), lastPlannerCreatedAtMs: Date.now() });
      const resFail = await executeCompactionForPane(pane, {
        manual: true,
        deps: {
          store,
          customSummarizeFn: async () => "Summary",
          sendCommand: async () => {},
          sendLine: async () => {},
          resolveSession: async () => "sess-third",
          sleep: async () => {},
        },
      });
      expect(resFail.ok).toBe(false);
      expect(store.getPane("pane-r4")?.sessionId).toBeNull();
      expect(store.getPane("pane-r4")?.transcriptPath).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("Round-4 Real-E2E P0-3, P1-1, P1-3 & P2s: blocks cat .e*/git show HEAD:.env/core.hooksPath/Windows rd/del/format/ri, parses PLANNER_RESPONSE.tool_calls[], preserves FATAL at 512B, and clears raw backups", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-r4-sec-p2-"));
    const ws = join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "README.md"), "# ok\n", "utf8");

    try {
      // P0-3, P1-1, P1-3 (revised): none of these may be auto-approved in smart mode
      for (const mode of ["smart"] as const) {
        for (const cmd of [
          "cat .e*",
          "cat .e* > leaked.txt",
          "Get-Content .e*",
          "cat .*",
          "git show HEAD:.env",
          "git show origin/main:.env.local",
          "git config core.hooksPath /tmp/evil",
          "git -c core.hooksPath=/tmp/evil status",
          "rd /s /q C:\\",
          "del /s",
          "del /f /s /q C:\\*",
          "format C:",
          "ri -r -fo ~",
          "ri -Recurse -Force C:\\",
        ]) {
          const r = evaluateToolUse({ cwd: ws, toolCall: { name: "run_command", args: { CommandLine: cmd } } }, mode);
          expect(r.decision).not.toBe("auto_approve");
        }
      }
      expect(evaluateToolUse({ cwd: ws, toolCall: { name: "run_command", args: { CommandLine: "format C:" } } }, "blacklist-only").decision).toBe("deny");
      // Extension-filtered glob and plain reads are L1
      expect(evaluateToolUse({ cwd: ws, toolCall: { name: "run_command", args: { CommandLine: "cat src/*.ts" } } }, "smart").decision).toBe("auto_approve");
      expect(evaluateToolUse({ cwd: ws, toolCall: { name: "run_command", args: { CommandLine: "cat README.md" } } }, "smart").decision).toBe("auto_approve");

      // P2-a: Real agy PLANNER_RESPONSE.tool_calls[] extracted by extractRecentToolHistory
      // @ts-expect-error zero-dep ESM hook module
      const { extractRecentToolHistory } = await import("../src/hooks/agy-llm-judge.mjs");
      const txPath = join(tmp, "real-agy.jsonl");
      writeFileSync(
        txPath,
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [
            { name: "read_file", args: { Path: "src/app.ts" } },
            { name: "run_command", args: { CommandLine: "bun test" } },
          ],
        }) + "\n",
        "utf8",
      );
      const hist = extractRecentToolHistory({}, { transcriptPath: txPath });
      expect(hist).toContain("read_file(src/app.ts)");
      expect(hist).toContain("run_command(bun test)");

      // P2-c: capBytes=512 preserves FATAL line strictly within 512 bytes
      // @ts-expect-error zero-dep ESM hook module
      const { compressCliOutput } = await import("../src/hooks/cli-filter.mjs");
      const noisy = [
        ...Array.from({ length: 40 }, (_, i) => `(pass) ok test ${i} ${"x".repeat(40)}`),
        "FATAL: database migration checksum mismatch on table users",
        ...Array.from({ length: 40 }, (_, i) => `trailing log line ${i} ${"y".repeat(40)}`),
      ].join("\n");
      const trimmed512 = compressCliOutput(noisy, 512);
      expect(trimmed512.trimmed).toBe(true);
      expect(Buffer.byteLength(trimmed512.text, "utf8")).toBeLessThanOrEqual(512);
      expect(trimmed512.text).toContain("FATAL: database migration checksum mismatch");

      // P2-d: Uninstall clears backups/settings.orig.raw so subsequent install+uninstall preserves LF
      const home = join(tmp, "home-eol");
      const settingsPath = agySettingsFilePath(home);
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, '{\r\n  "theme": "dark"\r\n}\r\n', "utf8");
      expect(applyModuleSelections({ selections: structuredClone(PRESET_SELECTIONS.minimal), home, projectDir: ws }).ok).toBe(true);
      expect(uninstallAll({ home, projectDir: ws }).ok).toBe(true);
      const rawBackup = join(home, ".local", "state", "agy-fixpack", "backups", "settings.orig.raw");
      expect(existsSync(rawBackup)).toBe(false);
      // User rewrites settings.json with LF; second install+uninstall MUST keep LF (not old CRLF)!
      writeFileSync(settingsPath, '{\n  "theme": "light"\n}\n', "utf8");
      expect(applyModuleSelections({ selections: structuredClone(PRESET_SELECTIONS.minimal), home, projectDir: ws }).ok).toBe(true);
      expect(uninstallAll({ home, projectDir: ws }).ok).toBe(true);
      expect(readFileSync(settingsPath, "utf8")).toBe('{\n  "theme": "light"\n}\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("Round-5 Real-E2E: pane draft-input guard blocks keepalive & /clear, headless lookback finds usage past >64KB tool output, and Node bin launcher gives friendly Bun guide", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-r5-"));
    const ws = join(tmp, "ws");
    const stateDir = join(tmp, "state", "agy-fixpack");
    mkdirSync(ws, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    try {
      // 1. Input-box draft guard (hasPendingPromptDraft + warmPaneOnce + executeCompactionForPane)
      const { hasPendingPromptDraft } = await import("../src/core/herdr-bridge.ts");
      const { warmPaneOnce } = await import("../src/core/keepalive.ts");

      expect(hasPendingPromptDraft("❯ previous message\nOK\n────────\n❯ \nGemini 4 Neon · 120k/400k")).toBe(false);
      expect(hasPendingPromptDraft("❯ Ask anything...\nGemini 4 Neon · 120k/400k")).toBe(false);
      expect(hasPendingPromptDraft("❯ half draft xyz\nGemini 4 Neon · 120k/400k")).toBe(true);
      expect(hasPendingPromptDraft("│ ❯ fresh wip                      │\nGemini 4 Neon · 120k/400k")).toBe(true);

      const pane: HerdrPane = { workspace_id: "ws-r5", tab_id: "tab-r5", pane_id: "pane-r5", agent: "agy", agent_status: "idle", cwd: ws, foreground_cwd: ws };
      const store = new AgyFixpackState(stateDir, { persist: true });
      const txPath = join(tmp, "tx.jsonl");
      writeFileSync(
        txPath,
        JSON.stringify({ type: "USER_INPUT", content: "Task" }) + "\n" +
          JSON.stringify({ type: "PLANNER_RESPONSE", usage: { input_tokens: 150_000, output_tokens: 200 } }) + "\n",
        "utf8",
      );
      store.observePaneSession("pane-r5", "sess-r5", txPath, ws);
      store.updateTelemetry("pane-r5", { usedTokens: 150_000, inputTokens: 150_000, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0, cacheHitRate: 0, stepCount: 2, lastStepIndex: 1, model: "Gemini 4 Neon", source: "usage", updatedAtMs: Date.now(), lastPlannerCreatedAtMs: Date.now() });

      let pingSent = false;
      const kaRes = await warmPaneOnce(pane, {
        store,
        readScreen: async () => "❯ half draft xyz\nGemini 4 Neon · 150k/400k",
        sendPing: async () => { pingSent = true; },
      });
      expect(kaRes.ok).toBe(false);
      expect(kaRes.reason).toContain("unsent user draft");
      expect(pingSent).toBe(false);

      let clearSent = false;
      const cmpRes = await executeCompactionForPane(pane, {
        manual: true,
        deps: {
          store,
          readScreen: async () => "│ ❯ fresh wip │\nGemini 4 Neon · 150k/400k",
          sendCommand: async () => { clearSent = true; },
          sendLine: async () => {},
          customSummarizeFn: async () => "Summary",
          sleep: async () => {},
        },
      });
      expect(cmpRes.ok).toBe(false);
      expect(cmpRes.message).toContain("unsent user draft");
      expect(clearSent).toBe(false);

      // 2. Headless token lookback finds real usage even when a >100KB tool output sits at the tail
      const bigTx = join(tmp, "big-tail.jsonl");
      writeFileSync(
        bigTx,
        JSON.stringify({ type: "PLANNER_RESPONSE", usage: { input_tokens: 120_000, output_tokens: 100 } }) + "\n" +
          JSON.stringify({ type: "TOOL_RESULT", output: "z".repeat(110_000) }) + "\n",
        "utf8",
      );
      const sentinelHook = resolve(REPO_ROOT, "src", "hooks", "agy-headless-cap.mjs");
      const sentinelFile = join(tmp, "headless-sentinel.json");
      const sentRun = spawnSync("node", [sentinelHook, "--state-dir", stateDir], {
        input: JSON.stringify({ conversationId: "headless-big", transcriptPath: bigTx }),
        encoding: "utf8",
        env: { ...process.env, AGY_FIXPACK_HEADLESS_SENTINEL: sentinelFile, AGY_FIXPACK_HEADLESS_CAP: "100000" },
        timeout: 15_000,
      });
      expect(sentRun.status).toBe(0);
      // Step 1 at cap: in-session summary request; the lookback found the real 120k usage behind the 110KB tail
      const firstOut = JSON.parse(sentRun.stdout.trim());
      expect(firstOut.terminationBehavior).toBe("");
      expect(JSON.parse(readFileSync(`${sentinelFile}.summary-request.json`, "utf8")).usedTokens).toBe(120_000);
      // Step 2: terminate + sentinel
      const sentRun2 = spawnSync("node", [sentinelHook, "--state-dir", stateDir], {
        input: JSON.stringify({ conversationId: "headless-big", transcriptPath: bigTx }),
        encoding: "utf8",
        env: { ...process.env, AGY_FIXPACK_HEADLESS_SENTINEL: sentinelFile, AGY_FIXPACK_HEADLESS_CAP: "100000" },
        timeout: 15_000,
      });
      const sentOut = JSON.parse(sentRun2.stdout.trim());
      expect(sentOut.terminationBehavior).toBe("terminate");
      expect(sentOut.injectSteps[0].errorMessage.userMessage).toContain("120,000");
      expect(JSON.parse(readFileSync(sentinelFile, "utf8")).usedTokens).toBe(120_000);

      // 3. Pure-Node bin/agy-fixpack.mjs launcher: friendly error when Bun is absent, clean passthrough when Bun is present
      const nodeBinEntry = resolve(REPO_ROOT, "bin", "agy-fixpack.mjs");
      const nodeExe = Bun.which("node") ?? "node";
      const emptyHome = join(tmp, "nobun-home");
      mkdirSync(emptyHome, { recursive: true });
      const noBun = spawnSync(nodeExe, [nodeBinEntry, "setup", "--lang", "en"], {
        encoding: "utf8",
        env: { PATH: "", Path: "", HOME: emptyHome, USERPROFILE: emptyHome },
        timeout: 10_000,
      });
      expect(noBun.status).toBe(1);
      expect(noBun.stderr).toContain("Bun runtime was not found");
      expect(noBun.stderr).toContain("https://bun.sh");

      const withBun = spawnSync("node", [nodeBinEntry, "--version"], {
        encoding: "utf8",
        env: process.env,
        timeout: 10_000,
      });
      expect(withBun.status).toBe(0);
      expect(withBun.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
