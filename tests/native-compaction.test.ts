// Native compaction design: agy compacts by itself (threshold handed over as AGY_CLI_AUTO_COMPACT_OVERRIDE, or
// `/compact`), the daemon only sends `/compact` for Idle-to-Compact, and a PreInvocation hook adds workspace state
// once after each CHECKPOINT. Behaviour measured on real agy 1.5.22: CHECKPOINT steps land in the same transcript,
// `/compact` itself fires PreInvocation, subagents carry `lastUserInput: ""`, and `hc run` gives the pane the herdr
// server's environment (not the caller's).
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// @ts-expect-error zero-dep ESM hook script
import { buildRestoreMessage, evaluateCompactRestore, parseSteps, pendingCheckpoint, RESTORE_MARKER } from "../src/hooks/agy-compact-restore.mjs";
// @ts-expect-error zero-dep ESM hook script
import { formatStatusLine, stripAnsi } from "../src/hooks/agy-statusline.mjs";
import { agyProcessEnv, AUTO_COMPACT_ENV, compactionOverrideTokens, runAgyWrapper } from "../src/core/agy-wrapper.ts";
import { executeCompactionForPane, tickAgyTelemetry } from "../src/core/compaction/controller.ts";
import { tickAgyKeepaliveMonitor } from "../src/core/keepalive.ts";
import { reapOrphanedPanes, recordOwnedPane } from "../src/core/owned-panes.ts";
import { AgyFixpackState } from "../src/core/state.ts";
import { createTuiState, TUI_FIELDS } from "../src/cli/setup-tui.ts";
import type { HerdrPane } from "../src/shared/types.ts";

const HOOK = resolve(import.meta.dir, "..", "src", "hooks", "agy-compact-restore.mjs");
const step = (o: Record<string, unknown>) => JSON.stringify({ status: "DONE", ...o });

function transcriptWithCheckpoint(): string {
  return [
    step({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nRefactor the parser in src/parser.ts\n</USER_REQUEST>" }),
    step({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: { Path: "/w/src/parser.ts" } }] }),
    step({ step_index: 2, type: "GENERIC", content: "ok" }),
    step({ step_index: 3, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }] }),
    step({ step_index: 4, type: "GENERIC", content: "tests/parser.test.ts:\nerror: expected 3, got 4\n1 fail" }),
    step({ step_index: 5, type: "USER_INPUT", content: "<USER_REQUEST>\nkeep the public API unchanged, do not touch src/legacy\n</USER_REQUEST>" }),
    step({ step_index: 6, type: "USER_INPUT", content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>" }),
    step({ step_index: 7, type: "CHECKPOINT", content: "# Resuming from a compaction\n# User Requests\n1. Refactor the parser in src/parser.ts\n<summary>...</summary>" }),
  ].join("\n") + "\n";
}

const fakeGit = (_cwd: string, args: string[]) =>
  args[0] === "status" ? "## main...origin/main [ahead 1]\n M src/parser.ts" : args[0] === "diff" ? " src/parser.ts | 12 ++++++------" : null;

describe("compact-restore hook: hard state once after each CHECKPOINT", () => {
  it("adds git state, edited files, the failing command and the user message the summary does not quote", () => {
    const steps = parseSteps(transcriptWithCheckpoint());
    const cp = pendingCheckpoint(steps);
    expect(cp).toBe(7);
    const msg = buildRestoreMessage(steps, cp, "/w", fakeGit) as string;
    expect(msg.startsWith(RESTORE_MARKER)).toBe(true);
    expect(msg).toContain("do not re-read files or re-run commands only to confirm them");
    expect(msg).toContain("M src/parser.ts");
    expect(msg).toContain("src/parser.ts | 12");
    expect(msg).toContain("- `/w/src/parser.ts`");
    expect(msg).toContain("`bun test` -> error: expected 3, got 4");
    // quoted in agy's summary already -> not repeated; not quoted -> carried verbatim; slash commands skipped
    expect(msg).not.toContain("- Refactor the parser");
    expect(msg).toContain("- keep the public API unchanged, do not touch src/legacy");
    expect(msg).not.toContain("- /compact");
  });

  it("injects once: a restore message after the CHECKPOINT, or the marker file, stops a second injection", () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-restore-"));
    try {
      const tx = join(dir, "transcript_full.jsonl");
      writeFileSync(tx, transcriptWithCheckpoint());
      const payload = { conversationId: "conv-1", transcriptPath: tx, cwd: dir, lastUserInput: "continue" };
      const opts = { stateDir: join(dir, "state"), gitRunner: fakeGit };
      const first = evaluateCompactRestore(payload, opts);
      expect(first.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(RESTORE_MARKER);
      expect(evaluateCompactRestore(payload, opts)).toEqual({});
      // Once agy wrote the injected step, the transcript alone is enough (marker file gone).
      rmSync(join(dir, "state"), { recursive: true, force: true });
      appendFileSync(tx, step({ step_index: 8, type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>${RESTORE_MARKER} — x]</SYSTEM_MESSAGE>` }) + "\n");
      expect(evaluateCompactRestore(payload, opts)).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips subagents and the `/compact` input itself, and does nothing without a CHECKPOINT", () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-restore-"));
    try {
      const tx = join(dir, "transcript_full.jsonl");
      writeFileSync(tx, transcriptWithCheckpoint());
      const base = { conversationId: "c", transcriptPath: tx, cwd: dir };
      const opts = { stateDir: join(dir, "s"), gitRunner: fakeGit };
      expect(evaluateCompactRestore({ ...base, lastUserInput: "" }, opts)).toEqual({});
      // `/compact` in progress: an earlier CHECKPOINT was never restored, the newest `/compact` has none after it yet.
      writeFileSync(tx, transcriptWithCheckpoint() + step({ step_index: 8, type: "USER_INPUT", content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>" }) + "\n");
      expect(evaluateCompactRestore({ ...base, lastUserInput: "/compact" }, opts)).toEqual({});
      writeFileSync(tx, step({ step_index: 0, type: "USER_INPUT", content: "hi" }) + "\n");
      expect(evaluateCompactRestore({ ...base, lastUserInput: "hi" }, opts)).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores when a background task wakes the agent after /compact (lastUserInput is still \"/compact\")", () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-restore-"));
    try {
      const tx = join(dir, "transcript_full.jsonl");
      writeFileSync(
        tx,
        transcriptWithCheckpoint() +
          step({ step_index: 8, type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>Background task task-3 finished with exit code 0</SYSTEM_MESSAGE>" }) + "\n",
      );
      const out = evaluateCompactRestore(
        { conversationId: "bg-wake", transcriptPath: tx, cwd: dir, lastUserInput: "/compact" },
        { stateDir: join(dir, "state"), gitRunner: fakeGit },
      );
      expect(out.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(RESTORE_MARKER);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs as a real node hook and answers with injectSteps", () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-restore-"));
    try {
      const tx = join(dir, "transcript_full.jsonl");
      writeFileSync(tx, transcriptWithCheckpoint());
      const res = spawnSync("node", [HOOK, "--state-dir", join(dir, "state")], {
        input: JSON.stringify({ conversationId: "c2", transcriptPath: tx, cwd: dir, lastUserInput: "go on", hookEventName: "PreInvocation" }),
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(res.status).toBe(0);
      const out = JSON.parse(res.stdout.trim());
      expect(out.injectSteps[0].systemMessage.systemMessage).toContain("/w/src/parser.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Idle-to-Compact sends agy's native /compact", () => {
  function setup(root: string) {
    const tx = join(root, "transcript_full.jsonl");
    writeFileSync(tx, step({ step_index: 0, type: "USER_INPUT", content: "hi" }) + "\n");
    const store = new AgyFixpackState(join(root, "state"), { persist: true });
    store.observePaneSession("p1", "conv", tx, root);
    const pane: HerdrPane = { workspace_id: "w", tab_id: "t", pane_id: "p1", agent: "agy", agent_status: "idle", cwd: root };
    return { tx, store, pane };
  }

  it("succeeds once a new CHECKPOINT appears in the same transcript", async () => {
    const root = mkdtempSync(join(tmpdir(), "agyfx-native-"));
    try {
      const { tx, store, pane } = setup(root);
      const sent: string[] = [];
      const res = await executeCompactionForPane(pane, {
        deps: {
          store,
          sendCommand: async (_p, cmd) => {
            sent.push(cmd);
            appendFileSync(tx, step({ step_index: 1, type: "CHECKPOINT", content: "summary" }) + "\n");
          },
          readScreen: async () => null,
          sleep: async () => {},
        },
      });
      expect(res.ok).toBe(true);
      expect(sent).toEqual(["/compact"]);
      expect(store.getPane("p1")?.sessionId).toBe("conv");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never types over an unsent draft, and backs off after a /compact that produced no CHECKPOINT", async () => {
    const root = mkdtempSync(join(tmpdir(), "agyfx-native-"));
    try {
      const { store, pane } = setup(root);
      const sent: string[] = [];
      let now = 1_000_000;
      const deps = {
        store,
        sendCommand: async (_p: string, cmd: string) => { sent.push(cmd); },
        sleep: async (ms: number) => { now += ms; },
        now: () => now,
      };
      const draft = await executeCompactionForPane(pane, { deps: { ...deps, readScreen: async () => "│ > half-typed message │" } });
      expect(draft.ok).toBe(false);
      expect(sent).toEqual([]);

      const noCheckpoint = await executeCompactionForPane(pane, { deps: { ...deps, readScreen: async () => null } });
      expect(noCheckpoint.ok).toBe(false);
      expect(store.getPane("p1")?.lastError ?? "").toMatch(/no CHECKPOINT/);
      const again = await executeCompactionForPane(pane, { deps: { ...deps, readScreen: async () => null } });
      expect(again.message).toMatch(/Backing off/);
      expect(sent).toEqual(["/compact"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("wrapper: the compaction threshold goes to the agy process only", () => {
  it("sets AGY_CLI_AUTO_COMPACT_OVERRIDE from contextCap, and not when compaction is off", () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-ovr-"));
    try {
      const store = new AgyFixpackState(dir);
      store.updateConfig({ contextCap: 320_000, autoCompact: true });
      expect(compactionOverrideTokens(store.pluginDir, store.getConfig())).toBe(320_000);
      expect(agyProcessEnv({ PATH: "/bin" }, 320_000)[AUTO_COMPACT_ENV]).toBe("320000");
      expect(agyProcessEnv({ PATH: "/bin" }, null)[AUTO_COMPACT_ENV]).toBeUndefined();
      store.updateConfig({ autoCompact: false });
      expect(compactionOverrideTokens(store.pluginDir, store.getConfig())).toBeNull();
      store.updateConfig({ autoCompact: true });
      writeFileSync(join(store.pluginDir, "installed-manifest.json"), JSON.stringify({ selections: { moduleA: { contextCompaction400k: false } } }));
      expect(compactionOverrideTokens(store.pluginDir, store.getConfig())).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("headless -p runs the real agy once with the threshold (no relay); herdr and the daemon never get it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-ovr-"));
    try {
      const calls: Array<[string[], string | undefined]> = [];
      let daemonEnvValue: string | undefined = "unset";
      const code = await runAgyWrapper(["-p", "fix it"], {
        env: { PATH: "/usr/bin" },
        cwd: dir,
        stateDir: join(dir, "state"),
        resolveRealAgy: () => "/usr/bin/agy",
        ensureDaemon: (_s, e) => { daemonEnvValue = e[AUTO_COMPACT_ENV]; return true; },
        spawnInherit: async (cmd, opts) => { calls.push([cmd, opts.env[AUTO_COMPACT_ENV]]); return { exitCode: 3 }; },
      });
      expect(code).toBe(3);
      expect(calls).toEqual([[["/usr/bin/agy", "-p", "fix it"], "400000"]]);
      expect(daemonEnvValue).toBe("unset");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("plain terminal: the pane runs this wrapper (hc run cannot pass env), and leaving the terminal ends the pane", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-plain-"));
    try {
      const hc: string[][] = [];
      let state = "live";
      const code = await runAgyWrapper(["--model", "x"], {
        env: { PATH: "/usr/bin" },
        cwd: dir,
        stateDir: join(dir, "state"),
        isTTY: true,
        resolveRealAgy: () => "/usr/bin/agy",
        resolveHc: () => "/usr/local/bin/hc",
        ensureDaemon: () => true,
        selfCommand: ["/bun", "run", "/repo/bin/agy-fixpack.ts", "agy"],
        onEndSignal: () => () => {},
        spawnCapture: async (cmd) => {
          hc.push(cmd.slice(1));
          if (cmd[1] === "run") return { exitCode: 0, stdout: JSON.stringify({ address: "t9" }), stderr: "" };
          if (cmd[1] === "kill") state = "finished";
          if (cmd[1] === "get") return { exitCode: 0, stdout: JSON.stringify({ state, exit_code: state === "finished" ? 0 : null }), stderr: "" };
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        spawnInherit: async () => ({ exitCode: 0 }), // `hc attach` returned while agy still ran (detach / window gone)
      });
      expect(code).toBe(0);
      const run = hc.find((c) => c[0] === "run")!;
      expect(run.slice(run.indexOf("--") + 1)).toEqual(["/bun", "run", "/repo/bin/agy-fixpack.ts", "agy", "--model", "x"]);
      expect(hc.some((c) => c[0] === "kill" && c[1] === "t9")).toBe(true);
      expect(hc.some((c) => c[0] === "rm" && c[1] === "t9")).toBe(true);
      expect(existsSync(join(dir, "state", "agy-fixpack", "owned-panes", "t9.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inside a herdr pane the real agy gets the threshold and the bypass marker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-inpane-"));
    try {
      const envs: Array<Record<string, string | undefined>> = [];
      await runAgyWrapper([], {
        env: { HC_TERMINAL_ID: "t9" },
        cwd: dir,
        stateDir: join(dir, "state"),
        isTTY: true,
        resolveRealAgy: () => "/usr/bin/agy",
        ensureDaemon: () => true,
        spawnInherit: async (_c, opts) => { envs.push(opts.env); return { exitCode: 0 }; },
      });
      expect(envs[0]?.[AUTO_COMPACT_ENV]).toBe("400000");
      expect(envs[0]?.["AGY_FIXPACK_BYPASS"]).toBe("1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("daemon: panes left behind by a killed wrapper are ended", () => {
  it("ends only live owned panes whose wrapper is gone, and drops stale records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-reap-"));
    try {
      recordOwnedPane(dir, "t1", 111);
      recordOwnedPane(dir, "t2", 222);
      recordOwnedPane(dir, "t3", 333);
      const ended: string[] = [];
      const out = await reapOrphanedPanes(dir, new Set(["t1", "t2"]), async (p) => { ended.push(p); }, (pid) => pid === 222);
      expect(out).toEqual(["t1"]);
      expect(ended).toEqual(["t1"]);
      expect(existsSync(join(dir, "owned-panes", "t2.json"))).toBe(true);
      expect(existsSync(join(dir, "owned-panes", "t3.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("status line: the bar ceiling follows what agy actually does", () => {
  const payload = (size: number) => ({
    conversation_id: "c",
    model: { display_name: "M" },
    terminal_width: 160,
    context_window: { context_window_size: size, total_input_tokens: 100_000, current_usage: { input_tokens: 100_000 } },
  });
  function bar(cfg: Record<string, unknown>, manifest?: unknown, size = 1_048_576): string {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-slcap-"));
    try {
      mkdirSync(join(dir, "agy-fixpack"), { recursive: true });
      writeFileSync(join(dir, "agy-fixpack", "config.json"), JSON.stringify(cfg));
      if (manifest) writeFileSync(join(dir, "agy-fixpack", "installed-manifest.json"), JSON.stringify(manifest));
      return stripAnsi(formatStatusLine(payload(size), { stateDir: dir, noColor: true }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("uses the compaction cap when on, agy's window when off, and never exceeds the window", () => {
    expect(bar({ contextCap: 360_000 })).toContain("/360k");
    expect(bar({ contextCap: 360_000, autoCompact: false })).toContain("/1.0M");
    expect(bar({ contextCap: 360_000 }, { selections: { moduleA: { contextCompaction400k: false } } })).toContain("/1.0M");
    expect(bar({ contextCap: 400_000 }, undefined, 200_000)).toContain("/200k");
  });
});

describe("setup TUI: options that depend on others say so", () => {
  const ctx = { home: "/nonexistent-home", stateDir: "/nonexistent-state", projectDir: "/nonexistent-proj" } as never;
  const field = (id: string) => TUI_FIELDS.find((f) => f.id === id)!;

  it("flags L2 judge options outside the smart gate, keepalive without binding, and an ROI above the cap", () => {
    const s = createTuiState("en", ctx);
    s.selections.moduleD = "herdr-skip-perms-blacklist";
    expect(field("judge.enabled").inactiveWhen?.(s)?.en).toMatch(/smart/);
    s.selections.moduleD = "smart-pretooluse-gate";
    expect(field("judge.enabled").inactiveWhen?.(s)).toBeNull();

    s.sessionBinding = false;
    expect(field("keepalive.enabled").inactiveWhen?.(s)?.en).toMatch(/session binding/);
    s.sessionBinding = true;
    s.selections.moduleA.keepaliveCacheWarm = false;
    expect(field("keepalive.compactOnMaxPings").inactiveWhen?.(s)?.en).toMatch(/keepalive is off/);

    s.selections.moduleA.keepaliveCacheWarm = true;
    s.selections.moduleA.contextCompaction400k = true;
    s.config.contextCap = 100_000;
    s.config.keepalive.minTokensRoi = 120_000;
    expect(field("keepalive.minTokensRoi").inactiveWhen?.(s)?.en).toMatch(/never runs/);
    s.selections.moduleA.contextCompaction400k = false;
    expect(field("compaction.contextCap").inactiveWhen?.(s)?.en).toMatch(/own default/);
  });
});


// Field report (Windows, agy 1.5.23): after Idle-to-Compact the daemon sent a second `/compact` 90 s later. Its own
// `/compact` + CHECKPOINT read as user activity, the CHECKPOINT's usage (the size before compacting, 117k) passed
// the ROI gate, the old request time made the stretch "cold", and the cold branch compacted again after the cooldown.
describe("Idle-to-Compact compacts once and then waits for the next model reply", () => {
  it("replays the reported chain on a real transcript for an hour: exactly one /compact", async () => {
    const root = mkdtempSync(join(tmpdir(), "agyfx-ic-once-"));
    try {
      const tx = join(root, "transcript_full.jsonl");
      const t0 = Date.parse("2026-12-03T12:50:00Z");
      const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
      const usage = (total: number) => ({ input_tokens: 2_000, cache_read_tokens: total - 2_000, output_tokens: 20, model: "gemini-4-hydrogen-low" });
      let idx = 0;
      const add = (o: Record<string, unknown>) => appendFileSync(tx, step({ step_index: idx++, ...o }) + "\n");
      add({ type: "USER_INPUT", content: "<USER_REQUEST>\nwork on the plan\n</USER_REQUEST>", created_at: iso(t0) });
      add({ type: "PLANNER_RESPONSE", content: "done for now", created_at: iso(t0), ...usage(117_300) });

      const store = new AgyFixpackState(join(root, "state"), { persist: true });
      store.updateConfig({
        compactCooldownMs: 90_000,
        keepalive: { enabled: true, intervalsSec: [195], maxPingsPerIdle: 2, minTokensRoi: 60_000, jitterSec: 0, compactOnMaxPings: true },
      });
      store.observePaneSession("t2d", "conv", tx, root);
      const pane: HerdrPane = { workspace_id: "w", tab_id: "t", pane_id: "t2d", agent: "agy", agent_status: "idle", cwd: root };

      let now = t0 + 1_000;
      const typed: string[] = [];
      const compactDeps = {
        store,
        now: () => now,
        readScreen: async () => null,
        sleep: async (ms: number) => { now += ms; },
        sendCommand: async (_p: string, cmd: string) => {
          typed.push(cmd);
          add({ type: "USER_INPUT", content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>", created_at: iso(now) });
          // agy records the compaction call's usage on the CHECKPOINT: the size BEFORE compacting.
          add({ type: "CHECKPOINT", content: "# Resuming from a compaction", created_at: iso(now), ...usage(117_300) });
        },
      };
      const kaDeps = {
        store,
        now: () => now,
        random: () => 0.5,
        readScreen: async () => null,
        sendPing: async (_p: string, text: string) => {
          typed.push("ping");
          add({ type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`, created_at: iso(now) });
          add({ type: "PLANNER_RESPONSE", content: "OK", created_at: iso(now), ...usage(117_400) });
        },
        idleCompact: (p: HerdrPane) => executeCompactionForPane(p, { manual: false, deps: compactDeps }),
      };

      for (let elapsed = 0; elapsed < 3_600_000; elapsed += 15_000) {
        tickAgyTelemetry([pane], { store });
        await tickAgyKeepaliveMonitor([pane], kaDeps);
        now += 15_000;
      }

      expect(typed.filter((c) => c === "ping").length).toBe(2);
      expect(typed.filter((c) => c === "/compact")).toEqual(["/compact"]);
      expect(store.getPane("t2d")?.keepalive.inactiveReason).toBe("compacted");

      // The user comes back: a new turn re-arms keepalive for a new stretch.
      add({ type: "USER_INPUT", content: "<USER_REQUEST>\ncontinue\n</USER_REQUEST>", created_at: iso(now) });
      add({ type: "PLANNER_RESPONSE", content: "continuing", created_at: iso(now), ...usage(80_000) });
      tickAgyTelemetry([pane], { store });
      await tickAgyKeepaliveMonitor([pane], kaDeps);
      expect(store.getPane("t2d")?.keepalive.inactiveReason).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the controller itself refuses an automatic /compact when nothing was said since the last CHECKPOINT", async () => {
    const root = mkdtempSync(join(tmpdir(), "agyfx-ic-guard-"));
    try {
      const tx = join(root, "transcript_full.jsonl");
      writeFileSync(tx, [
        step({ step_index: 0, type: "USER_INPUT", content: "hi" }),
        step({ step_index: 1, type: "PLANNER_RESPONSE", content: "hello" }),
        step({ step_index: 2, type: "USER_INPUT", content: "/compact" }),
        step({ step_index: 3, type: "CHECKPOINT", content: "summary" }),
      ].join("\n") + "\n");
      const store = new AgyFixpackState(join(root, "state"), { persist: true });
      store.observePaneSession("p1", "conv", tx, root);
      const pane: HerdrPane = { workspace_id: "w", tab_id: "t", pane_id: "p1", agent: "agy", agent_status: "idle", cwd: root };
      const sent: string[] = [];
      let now = 1_000_000;
      const deps = {
        store,
        now: () => now,
        readScreen: async () => null,
        sleep: async (ms: number) => { now += ms; },
        sendCommand: async (_p: string, c: string) => {
          sent.push(c);
          appendFileSync(tx, step({ step_index: 4, type: "CHECKPOINT", content: "summary 2" }) + "\n");
        },
      };
      const auto = await executeCompactionForPane(pane, { deps });
      expect(auto.ok).toBe(false);
      expect(auto.message).toMatch(/already compacted/);
      expect(sent).toEqual([]);
      // A /compact the user asks for explicitly is still sent.
      await executeCompactionForPane(pane, { manual: true, deps });
      expect(sent).toEqual(["/compact"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
