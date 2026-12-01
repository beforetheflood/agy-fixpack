// Regression tests for interactive /clear compaction state, daemon pid/lock handling, the cloud safety log scan and
// keepalive token-spend guards. Everything runs in temp dirs with injected probes; no real daemon state is touched.
import { describe, expect, it } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDaemonLock } from "../src/cli/daemon.ts";
import { stopRunningDaemonIfAny } from "../src/cli/installer.ts";
import { defaultEnsureBackgroundDaemon } from "../src/core/agy-wrapper.ts";
import { executeCompactionForPane } from "../src/core/compaction/controller.ts";
import { commandLineLooksLikeDaemon, daemonStopFilePath } from "../src/core/daemon-pid.ts";
import { classifyKeepaliveModelFamily, tickAgyKeepaliveMonitor } from "../src/core/keepalive.ts";
import { scanAntigravitySafetyLogs, tickAgySafetyMonitor } from "../src/core/safety-monitor.ts";
import { AgyFixpackState } from "../src/core/state.ts";
import type { HerdrPane, TokenTelemetry } from "../src/shared/types.ts";
import { answeringSummaryRequests, steppingClock } from "./in-session-summary.ts";

const OLD_ID = "11111111-aaaa-bbbb-cccc-000000000001";
const NEW_ID = "22222222-aaaa-bbbb-cccc-000000000002";
const OTHER_ID = "33333333-aaaa-bbbb-cccc-000000000003";

function txPathFor(brain: string, id: string): string {
  return join(brain, id, ".system_generated", "logs", "transcript_full.jsonl");
}

function setupCompaction(root: string) {
  const brain = join(root, "brain");
  const oldTx = txPathFor(brain, OLD_ID);
  mkdirSync(join(oldTx, ".."), { recursive: true });
  writeFileSync(
    oldTx,
    JSON.stringify({ type: "USER_INPUT", content: "Build the parser" }) + "\n" +
      JSON.stringify({ type: "PLANNER_RESPONSE", usage: { input_tokens: 140_000, output_tokens: 10 } }) + "\n",
  );
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const store = new AgyFixpackState(join(root, "state"), { persist: true });
  store.updateConfig({ contextCap: 100_000 });
  store.observePaneSession("p1", OLD_ID, oldTx, ws);
  const pane: HerdrPane = { workspace_id: "w", tab_id: "t", pane_id: "p1", agent: "agy", agent_status: "idle", cwd: ws, foreground_cwd: ws };
  return { brain, oldTx, ws, store, pane };
}

function telemetry(overrides: Partial<TokenTelemetry> = {}): TokenTelemetry {
  return {
    usedTokens: 160_000,
    inputTokens: 20_000,
    outputTokens: 400,
    cacheReadTokens: 140_000,
    cacheCreationTokens: 0,
    cacheHitRate: 140_000 / 160_000,
    stepCount: 12,
    lastStepIndex: 11,
    model: "gemini-4-neon-high",
    lastPlannerCreatedAtMs: null,
    source: "usage",
    updatedAtMs: 1_000_000,
    ...overrides,
  };
}

function idlePane(paneId: string, status: HerdrPane["agent_status"] = "idle"): HerdrPane {
  return { pane_id: paneId, workspace_id: "w", tab_id: "t", title: paneId, cwd: "/tmp", agent: "agy", agent_status: status };
}

describe("interactive /clear compaction: compacted sessions stay closed", () => {
  it("a stale binding for the compacted session neither re-attaches it nor reverts the generation", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-revert-"));
    try {
      const { brain, oldTx, ws, store, pane } = setupCompaction(root);
      const res = await executeCompactionForPane(pane, {
        manual: true,
        deps: {
          store,
          sendCommand: async (_p, cmd) => {
            if (cmd === "/clear") mkdirSync(join(brain, NEW_ID), { recursive: true });
          },
          sendLine: answeringSummaryRequests(),
          resolveSession: async () => OLD_ID, // SessionStart has not fired yet: the binding still names the old id
          getPaneStatus: async () => "idle",
          sleep: async () => {},
        },
      });
      expect(res.ok).toBe(true);
      expect(store.getPane("p1")?.generation).toBe(2);

      // Next daemon tick: the binding file still points at the old session.
      store.observePaneSession("p1", OLD_ID, oldTx, ws);
      expect(store.getPane("p1")?.sessionId).toBe(NEW_ID);
      expect(store.getPane("p1")?.generation).toBe(2);

      // ...and after a daemon restart.
      store.save(true);
      const reloaded = new AgyFixpackState(join(root, "state"), { persist: true });
      expect(reloaded.getPane("p1")?.sessionId).toBe(NEW_ID);
      reloaded.observePaneSession("p1", OLD_ID, oldTx, ws);
      expect(reloaded.getPane("p1")?.generation).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("an unconfirmed rotation unbinds the pane and neither the old binding nor a restart re-attaches the capped transcript", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-unbind-"));
    try {
      const { oldTx, ws, store, pane } = setupCompaction(root);
      const res = await executeCompactionForPane(pane, {
        manual: true,
        deps: {
          store,
          sendCommand: async () => {}, // no new conversation dir appears
          sendLine: answeringSummaryRequests(),
          resolveSession: async () => OLD_ID,
          getPaneStatus: async () => "idle",
          sleep: async () => {},
        },
      });
      expect(res.ok).toBe(false);
      expect(store.getPane("p1")?.sessionId).toBeNull();
      store.observePaneSession("p1", OLD_ID, oldTx, ws);
      expect(store.getPane("p1")?.sessionId).toBeNull();

      store.save(true);
      const reloaded = new AgyFixpackState(join(root, "state"), { persist: true });
      expect(reloaded.getPane("p1")?.sessionId).toBeNull();
      expect(reloaded.getPane("p1")?.transcriptPath).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores new conversation dirs owned by other panes, used by another run, or created by subagents", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-race-"));
    try {
      const { brain, store, pane } = setupCompaction(root);
      const otherTx = txPathFor(brain, OTHER_ID);
      const summarizerId = "44444444-aaaa-bbbb-cccc-000000000004";
      const subagentId = "55555555-aaaa-bbbb-cccc-000000000005";
      const sent: string[] = [];
      const res = await executeCompactionForPane(pane, {
        manual: true,
        deps: {
          store,
          sendCommand: async (_p, cmd) => {
            sent.push(cmd);
            if (cmd !== "/clear") return;
            mkdirSync(join(brain, NEW_ID), { recursive: true });
            // Concurrent sessions in the shared brain dir, all newer than ours.
            mkdirSync(join(otherTx, ".."), { recursive: true });
            store.observePaneSession("p2", OTHER_ID, otherTx, "/tmp");
            const sumTx = txPathFor(brain, summarizerId);
            mkdirSync(join(sumTx, ".."), { recursive: true });
            writeFileSync(sumTx, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "summarize" }) + "\n");
            const subTx = txPathFor(brain, subagentId);
            mkdirSync(join(subTx, ".."), { recursive: true });
            writeFileSync(subTx, JSON.stringify({ step_index: 0, type: "SYSTEM_MESSAGE", parent_conversation_id: OLD_ID }) + "\n");
            const later = new Date(Date.now() + 60_000);
            for (const id of [OTHER_ID, summarizerId, subagentId]) utimesSync(join(brain, id), later, later);
          },
          sendLine: answeringSummaryRequests(async (_p, line) => { sent.push(line); }),
          resolveSession: async () => OLD_ID,
          getPaneStatus: async () => "idle",
          sleep: async () => {},
        },
      });
      expect(res.ok).toBe(true);
      expect(store.getPane("p1")?.sessionId).toBe(NEW_ID);
      expect(store.getPane("p2")?.sessionId).toBe(OTHER_ID);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats two unused candidate dirs as ambiguous and never injects the handoff into a guessed session", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-ambig-"));
    try {
      const { brain, store, pane } = setupCompaction(root);
      const sent: string[] = [];
      const res = await executeCompactionForPane(pane, {
        manual: true,
        deps: {
          store,
          sendCommand: async (_p, cmd) => {
            sent.push(cmd);
            if (cmd === "/clear") {
              mkdirSync(join(brain, NEW_ID), { recursive: true });
              mkdirSync(join(brain, OTHER_ID), { recursive: true });
            }
          },
          sendLine: answeringSummaryRequests(async (_p, line) => { sent.push(line); }),
          resolveSession: async () => OLD_ID,
          getPaneStatus: async () => "idle",
          sleep: async () => {},
        },
      });
      expect(res.ok).toBe(false);
      expect(sent.some((l) => l.includes("AGY-FIXPACK HANDOFF"))).toBe(false);
      expect(store.getPane("p1")?.sessionId).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("interactive /clear compaction: in-session summary only, and in-flight tracking", () => {
  it("does not /clear when the session never writes its summary, records lastError and backs off automatic retries", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-nosummary-"));
    try {
      const { store, pane, ws } = setupCompaction(root);
      const sent: string[] = [];
      const deps = {
        store,
        // The session ignores the request: nothing is written.
        sendCommand: async (_p: string, cmd: string) => { sent.push(cmd); },
        sendLine: async (_p: string, line: string) => { sent.push(line); },
        resolveSession: async () => OLD_ID,
        getPaneStatus: async () => "idle" as const,
        sleep: async () => {},
        now: steppingClock(),
      };
      const res = await executeCompactionForPane(pane, { manual: true, deps });
      expect(res.ok).toBe(false);
      expect(res.inSessionSummary).toBe(false);
      expect(res.handoffFile).toBeNull();
      expect(sent.filter((l) => l.includes("COMPACT_SUMMARIZE"))).toHaveLength(1);
      expect(sent).not.toContain("/clear");
      expect(sent.some((l) => l.includes("AGY-FIXPACK HANDOFF"))).toBe(false);
      const rt = store.getPane("p1")!;
      expect(rt.sessionId).toBe(OLD_ID);
      expect(rt.generation).toBe(1);
      expect(rt.lastError ?? "").toMatch(/did not write its handoff summary/);
      expect(rt.lastError ?? "").toMatch(/\/clear was not sent/);
      expect(typeof rt.lastCompactFailureAtMs).toBe("number");
      // the temporary summary file never stays behind in the workspace
      expect(readdirSync(ws).filter((f) => f.startsWith(".agy-fixpack-summary-"))).toEqual([]);

      const again = await executeCompactionForPane(pane, { manual: false, deps });
      expect(again.ok).toBe(false);
      expect(again.message).toMatch(/backing off/i);
      expect(sent).not.toContain("/clear");
      expect(sent.filter((l) => l.includes("COMPACT_SUMMARIZE"))).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the summary the session wrote as L1 of the handoff and keeps the deterministic L0/L2/L3 layers", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-l1-"));
    try {
      const { brain, oldTx, store, pane } = setupCompaction(root);
      writeFileSync(
        oldTx,
        JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nBuild the parser\n</USER_REQUEST>" }) + "\n" +
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "ok", usage: { input_tokens: 140_000, output_tokens: 10 } }) + "\n",
      );
      const res = await executeCompactionForPane(pane, {
        manual: true,
        deps: {
          store,
          sendCommand: async (_p, cmd) => {
            if (cmd === "/clear") mkdirSync(join(brain, NEW_ID), { recursive: true });
          },
          sendLine: answeringSummaryRequests(async () => {}, "## Objective\nKeep decision MARKER-L1-77 across generations.\n\n## Next Move\n- Resume work on src/parser.ts."),
          resolveSession: async () => OLD_ID,
          getPaneStatus: async () => "idle",
          sleep: async () => {},
        },
      });
      expect(res.ok).toBe(true);
      expect(res.inSessionSummary).toBe(true);
      const handoff = readFileSync(res.handoffFile!, "utf8");
      expect(handoff).toContain("# L1 Semantic Decision Summary");
      expect(handoff).toContain("MARKER-L1-77");
      expect(handoff).toContain("# L0 Deterministic Hard State");
      expect(handoff).toContain("## L2 Verbatim Recent User Requests");
      expect(handoff).toContain("## L3 Raw Transcript Archive Pointer");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tracks a running compaction until the bootstrap is injected so shutdown can wait for it", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-drain-"));
    try {
      const { brain, store, pane } = setupCompaction(root);
      const sent: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const work = executeCompactionForPane(pane, {
        manual: true,
        deps: {
          store,
          sendCommand: async (_p, cmd) => {
            sent.push(cmd);
            if (cmd === "/clear") mkdirSync(join(brain, NEW_ID), { recursive: true });
          },
          sendLine: answeringSummaryRequests(async (_p, line) => {
            await gate;
            sent.push(line);
          }),
          resolveSession: async () => OLD_ID,
          getPaneStatus: async () => "idle",
          sleep: async () => {},
        },
      });
      expect(store.inFlightCompactions.size).toBe(1);
      for (let i = 0; i < 200 && !sent.includes("/clear"); i += 1) await Bun.sleep(5);
      expect(sent).toContain("/clear");
      let drained = false;
      const drain = store.drainInFlightCompactions(10_000).then((v) => { drained = v; });
      await Bun.sleep(20);
      expect(drained).toBe(false);
      release();
      await drain;
      expect(drained).toBe(true);
      expect(sent.some((l) => l.includes("AGY-FIXPACK HANDOFF"))).toBe(true);
      expect((await work).ok).toBe(true);
      expect(store.inFlightCompactions.size).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("daemon pid identity and lock", () => {
  function pluginDirWithPid(root: string, content: string): { stateDir: string; pluginDir: string; pidFile: string } {
    const stateDir = join(root, "state");
    const pluginDir = join(stateDir, "agy-fixpack");
    mkdirSync(pluginDir, { recursive: true });
    const pidFile = join(pluginDir, "daemon.pid");
    writeFileSync(pidFile, content);
    return { stateDir, pluginDir, pidFile };
  }

  it("never signals a live pid whose command line cannot be read (fails closed)", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-stop-unknown-"));
    try {
      const { stateDir, pidFile } = pluginDirWithPid(root, "424242 agy-fixpack-daemon\n");
      const kills: Array<[number, string | undefined]> = [];
      const res = stopRunningDaemonIfAny(stateDir, {
        platform: "linux",
        isAlive: () => true,
        readCommandLine: () => null,
        kill: (pid, sig) => { kills.push([pid, sig]); },
        sleepMs: () => {},
        gracefulTimeoutMs: 0,
      });
      expect(kills).toEqual([]);
      expect(res).toEqual({ stoppedPid: null, stillRunningPid: 424242 });
      expect(existsSync(pidFile)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats a pid recycled by another process as stale: no signal, pid file removed", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-stop-other-"));
    try {
      const { stateDir, pidFile } = pluginDirWithPid(root, "424242 agy-fixpack-daemon\n");
      const kills: number[] = [];
      const res = stopRunningDaemonIfAny(stateDir, {
        platform: "win32",
        isAlive: () => true,
        readCommandLine: () => "C:\\Windows\\System32\\svchost.exe -k netsvcs",
        kill: (pid) => { kills.push(pid); },
        sleepMs: () => {},
      });
      expect(kills).toEqual([]);
      expect(res).toEqual({ stoppedPid: null, stillRunningPid: null });
      expect(existsSync(pidFile)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("on Windows asks the daemon to stop via the stop file before any hard kill", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-stop-win-"));
    try {
      const { stateDir, pluginDir, pidFile } = pluginDirWithPid(root, "424242 agy-fixpack-daemon\n");
      let alive = true;
      let stopFileSeen = false;
      const kills: number[] = [];
      const res = stopRunningDaemonIfAny(stateDir, {
        platform: "win32",
        isAlive: () => alive,
        readCommandLine: () => "C:\\Users\\u\\.bun\\bin\\bun.exe run C:\\Users\\u\\agy-fixpack\\bin\\agy-fixpack.ts daemon --state-dir C:\\Users\\u\\state",
        kill: (pid) => { kills.push(pid); },
        sleepMs: () => {
          // The daemon notices its stop request and exits cleanly.
          if (existsSync(daemonStopFilePath(pluginDir))) {
            stopFileSeen = readFileSync(daemonStopFilePath(pluginDir), "utf8").startsWith("424242");
            alive = false;
          }
        },
      });
      expect(stopFileSeen).toBe(true);
      expect(kills).toEqual([]);
      expect(res).toEqual({ stoppedPid: 424242, stillRunningPid: null });
      expect(existsSync(pidFile)).toBe(false);
      expect(existsSync(daemonStopFilePath(pluginDir))).toBe(false);

      // A verified daemon that ignores the request is hard-killed only after the graceful timeout.
      writeFileSync(pidFile, "424243 agy-fixpack-daemon\n");
      let t = 0;
      let alive2 = true;
      const res2 = stopRunningDaemonIfAny(stateDir, {
        platform: "win32",
        isAlive: () => alive2,
        readCommandLine: () => "bun run C:\\agy-fixpack\\bin\\agy-fixpack.ts daemon",
        kill: (pid) => { kills.push(pid); alive2 = false; },
        sleepMs: (ms) => { t += ms; },
        now: () => t,
        gracefulTimeoutMs: 1_000,
      });
      expect(t).toBeGreaterThanOrEqual(1_000);
      expect(kills).toEqual([424243]);
      expect(res2.stoppedPid).toBe(424243);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("recognises daemon command lines", () => {
    expect(commandLineLooksLikeDaemon("/home/u/.bun/bin/bun run /home/u/agy-fixpack/bin/agy-fixpack.ts daemon --state-dir /home/u/s")).toBe(true);
    expect(commandLineLooksLikeDaemon("bun run src/cli/daemon.ts --once")).toBe(false); // no agy-fixpack in path
    expect(commandLineLooksLikeDaemon("bun run /opt/agy-fixpack/src/cli/daemon.ts")).toBe(true);
    expect(commandLineLooksLikeDaemon("node /home/u/agy-fixpack/bin/agy-fixpack.mjs doctor")).toBe(false);
    expect(commandLineLooksLikeDaemon("/usr/bin/node server.js")).toBe(false);
  });

  it("acquireDaemonLock reclaims a lock whose pid was recycled, respects a proven daemon, and gives an unverifiable young lock a grace period", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-lock-"));
    try {
      const lockFile = join(root, "daemon.pid");
      writeFileSync(lockFile, "424242 agy-fixpack-daemon\n");
      const lock = acquireDaemonLock(lockFile, { probe: () => "other" });
      expect(readFileSync(lockFile, "utf8").startsWith(`${process.pid} `)).toBe(true);
      lock.release();

      writeFileSync(lockFile, "424242 agy-fixpack-daemon\n");
      expect(() => acquireDaemonLock(lockFile, { probe: () => "daemon" })).toThrow(/already running/i);
      expect(() => acquireDaemonLock(lockFile, { probe: () => "unknown" })).toThrow(/may be starting/i);
      const later = acquireDaemonLock(lockFile, { probe: () => "unknown", now: () => Date.now() + 5 * 60_000 });
      later.release();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("acquireDaemonLock never deletes a lock while another process holds the reclaim marker (stale-lock race)", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-lock-race-"));
    try {
      const lockFile = join(root, "daemon.pid");
      writeFileSync(lockFile, "424242 agy-fixpack-daemon\n");
      writeFileSync(`${lockFile}.reclaim`, "999 agy-fixpack-daemon\n");
      expect(() => acquireDaemonLock(lockFile, { probe: () => "dead" })).toThrow(/reclaiming/i);
      expect(readFileSync(lockFile, "utf8")).toBe("424242 agy-fixpack-daemon\n");

      // The other process finished and now owns a live lock: re-checking under the marker refuses to delete it.
      rmSync(`${lockFile}.reclaim`);
      let calls = 0;
      expect(() =>
        acquireDaemonLock(lockFile, {
          probe: () => {
            calls += 1;
            if (calls === 1) {
              writeFileSync(lockFile, "525252 agy-fixpack-daemon\n");
              return "dead";
            }
            return "daemon";
          },
        }),
      ).toThrow(/already running/i);
      expect(readFileSync(lockFile, "utf8")).toBe("525252 agy-fixpack-daemon\n");
      expect(existsSync(`${lockFile}.reclaim`)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ensureBackgroundDaemon is not blocked by a stale pid file whose pid now belongs to another process", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-ensure-"));
    try {
      const pluginDir = join(root, "state", "agy-fixpack");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(join(pluginDir, "daemon.pid"), `${process.pid} agy-fixpack-daemon\n`); // alive, but not a daemon
      const repo = join(root, "repo");
      mkdirSync(join(repo, "bin"), { recursive: true });
      writeFileSync(join(repo, "bin", "agy-fixpack.ts"), "process.exit(0);\n");
      // On Windows the real launcher would start a detached process through WMI that keeps daemon.log open.
      const noRealLaunch = { startOutsideJob: () => 4242 };
      expect(defaultEnsureBackgroundDaemon(join(root, "state"), pluginDir, repo, { HOME: root }, () => "other", noRealLaunch)).toBe(true);
      expect(defaultEnsureBackgroundDaemon(join(root, "state"), pluginDir, repo, { HOME: root }, () => "daemon", noRealLaunch)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a running daemon shuts down cleanly on a stop request (graceful path used on Windows)", async () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-daemon-stop-"));
    try {
      const hc = join(root, "hc");
      writeFileSync(hc, "#!/bin/sh\necho '{\"terminals\":[]}'\n");
      chmodSync(hc, 0o755);
      const stateDir = join(root, "state");
      const logs = join(root, "logs");
      mkdirSync(logs, { recursive: true });
      const proc = Bun.spawn(
        [process.execPath, "run", join(import.meta.dir, "..", "src", "cli", "daemon.ts"), "--state-dir", stateDir, "--hc-bin", hc, "--log-dir", logs, "--interval-ms", "1000", "--json"],
        { stdout: "ignore", stderr: "ignore", env: { ...process.env, HOME: root, AGY_FIXPACK_STATE_DIR: stateDir } },
      );
      const pluginDir = join(stateDir, "agy-fixpack");
      const pidFile = join(pluginDir, "daemon.pid");
      for (let i = 0; i < 100 && !existsSync(pidFile); i += 1) await Bun.sleep(50);
      expect(existsSync(pidFile)).toBe(true);
      // Leftover request addressed to some older pid must be ignored (and cleaned up).
      writeFileSync(daemonStopFilePath(pluginDir), "1234567 agy-fixpack-daemon\n");
      await Bun.sleep(1_500);
      expect(proc.exitCode).toBeNull();
      writeFileSync(daemonStopFilePath(pluginDir), `${proc.pid} agy-fixpack-daemon\n`);
      const exitCode = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "timeout" as const)]);
      if (exitCode === "timeout") proc.kill();
      expect(exitCode).toBe(0);
      expect(existsSync(pidFile)).toBe(false);
      const state = JSON.parse(readFileSync(join(pluginDir, "state.json"), "utf8")) as { daemon?: unknown };
      expect(state.daemon ?? null).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});

function glogLine(atMs: number, body: string): string {
  const d = new Date(atMs);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `I${p(d.getMonth() + 1)}${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.000000 4242 monitor.go:1] ${body}`;
}

describe("cloud safety monitor: log tracking and alert hygiene", () => {
  it("keeps tracking the newest logs when more than 64 cli-*.log files exist", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-64-"));
    try {
      const logs = join(root, "logs");
      mkdirSync(logs, { recursive: true });
      const nowMs = Date.now();
      const names: string[] = [];
      for (let i = 0; i < 70; i += 1) {
        const day = String(1 + Math.floor(i / 24)).padStart(2, "0");
        const hour = String(i % 24).padStart(2, "0");
        const name = `cli-202612${day}_${hour}0000.log`;
        names.push(name);
        const file = join(logs, name);
        writeFileSync(file, glogLine(nowMs - 60_000, "Monitor sir_flash_lite FINISHED: triggered=false") + "\n");
        const mtime = new Date(nowMs - (70 - i) * 60_000);
        utimesSync(file, mtime, mtime);
      }
      const store = new AgyFixpackState(join(root, "state"), { persist: true });
      scanAntigravitySafetyLogs(store, { logDirs: [logs], nowMs });
      store.save(true);
      const reloaded = new AgyFixpackState(join(root, "state"), { persist: true });
      const tracked = [...reloaded.safetyLogOffsets.keys()].map((k) => k.split(/[\\/]/).pop()!);
      expect(tracked.length).toBeLessThanOrEqual(64);
      for (const newest of names.slice(-3)) expect(tracked).toContain(newest);
      expect(tracked).not.toContain(names[0]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never loses a FINISHED line split across two scans", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-split-"));
    try {
      const logs = join(root, "logs");
      mkdirSync(logs, { recursive: true });
      const file = join(logs, "cli-20261201_100000.log");
      const nowMs = Date.now();
      writeFileSync(file, glogLine(nowMs - 1_000, "starting\n"));
      const store = new AgyFixpackState(join(root, "state"), { persist: false });
      scanAntigravitySafetyLogs(store, { logDirs: [logs], nowMs });
      const full = glogLine(nowMs - 500, 'Monitor sir_flash_lite FINISHED: triggered=true, reason="obfuscated payload"') + "\n";
      const cut = full.indexOf("triggered=") + "triggered=tr".length;
      appendFileSync(file, full.slice(0, cut));
      const first = scanAntigravitySafetyLogs(store, { logDirs: [logs], nowMs: nowMs + 1 });
      expect(first.alerts.some((a) => a.kind === "sir_flash_lite_triggered")).toBe(false);
      appendFileSync(file, full.slice(cut));
      const second = scanAntigravitySafetyLogs(store, { logDirs: [logs], nowMs: nowMs + 2 });
      expect(second.alerts.some((a) => a.kind === "sir_flash_lite_triggered")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("persists the 5 h sir_flash_lite window across restarts and ignores historic triggered=true verdicts", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-cloud-"));
    try {
      const logs = join(root, "logs");
      mkdirSync(logs, { recursive: true });
      const nowMs = Date.now();
      const lines: string[] = [];
      for (let i = 0; i < 25; i += 1) lines.push(glogLine(nowMs - 3_600_000 + i * 1_000, "Monitor sir_flash_lite FINISHED: triggered=false"));
      lines.push(glogLine(nowMs - 2 * 3_600_000, 'Monitor sir_flash_lite FINISHED: triggered=true, reason="old"'));
      writeFileSync(join(logs, "cli-20261201_080000.log"), lines.join("\n") + "\n");
      const store = new AgyFixpackState(join(root, "state"), { persist: true });
      const res = scanAntigravitySafetyLogs(store, { logDirs: [logs], nowMs });
      expect(res.sirFlashLiteCount5h).toBe(26);
      expect(res.alerts.some((a) => a.kind === "sir_flash_lite_triggered")).toBe(false);
      store.save(true);
      const reloaded = new AgyFixpackState(join(root, "state"), { persist: true });
      expect(reloaded.cloudSafetyState.sirFlashLiteTimestamps.length).toBe(26);
      const again = scanAntigravitySafetyLogs(reloaded, { logDirs: [logs], nowMs: nowMs + 1_000 });
      expect(again.sirFlashLiteCount5h).toBe(26);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not count historic untimestamped 429s as a fresh burst and rate-limits the alert itself", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-ds-429-"));
    try {
      const store = new AgyFixpackState(join(root, "state"), { persist: false });
      const tx = join(root, "t.jsonl");
      const step = (i: number, extra: Record<string, unknown> = {}) =>
        JSON.stringify({ step_index: i, type: "SYSTEM_MESSAGE", status: "DONE", content: "HTTP 429 RESOURCE_EXHAUSTED", ...extra });
      writeFileSync(tx, [step(1), step(2), step(3)].join("\n") + "\n");
      store.observePaneSession("p1", "s1", tx);
      const pane = idlePane("p1");
      const nowMs = 10_000_000;
      expect(tickAgySafetyMonitor([pane], store, nowMs, { scanCloudLogs: false }).some((a) => a.kind === "rate_limit_spike")).toBe(false);

      appendFileSync(tx, [step(4), step(5), step(6)].join("\n") + "\n");
      const burst = tickAgySafetyMonitor([pane], store, nowMs + 15_000, { scanCloudLogs: false });
      expect(burst.filter((a) => a.kind === "rate_limit_spike").length).toBe(1);

      appendFileSync(tx, step(7) + "\n");
      const next = tickAgySafetyMonitor([pane], store, nowMs + 30_000, { scanCloudLogs: false });
      expect(next.some((a) => a.kind === "rate_limit_spike")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("keepalive: never pay for a ping into a likely-cold cache", () => {
  function kaStore(dir: string, extra: Record<string, unknown> = {}): AgyFixpackState {
    const store = new AgyFixpackState(dir);
    store.updateConfig({
      keepalive: { enabled: true, intervalsSec: [195], maxPingsPerIdle: 5, minTokensRoi: 120_000, jitterSec: 0, compactOnMaxPings: false },
      ...extra,
    });
    return store;
  }

  it("skips a ping that became due while the machine slept and stops for the idle stretch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-ds-ka-sleep-"));
    try {
      const store = kaStore(dir);
      const sent: string[] = [];
      let now = 5_000_000;
      store.updateTelemetry("p1", telemetry({ lastPlannerCreatedAtMs: now }));
      const deps = { store, sendPing: async (p: string) => { sent.push(p); }, now: () => now, random: () => 0.5 };
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps);
      now += 2 * 3_600_000; // laptop lid closed for two hours
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps);
      expect(sent).toEqual([]);
      expect(store.getPane("p1")?.keepalive.inactiveReason).toBe("cold");
      now += 195_000;
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps);
      expect(sent).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not ping right after a daemon restart with an old persisted idle anchor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-ds-ka-restart-"));
    try {
      let now = 5_000_000;
      const first = kaStore(dir);
      first.updateTelemetry("p1", telemetry({ lastPlannerCreatedAtMs: now }));
      await tickAgyKeepaliveMonitor([idlePane("p1")], { store: first, sendPing: async () => {}, now: () => now, random: () => 0.5 });
      first.save(true);

      now += 3 * 3_600_000;
      const restarted = new AgyFixpackState(dir);
      restarted.updateTelemetry("p1", telemetry({ lastPlannerCreatedAtMs: null }));
      const sent: string[] = [];
      await tickAgyKeepaliveMonitor([idlePane("p1")], { store: restarted, sendPing: async (p) => { sent.push(p); }, now: () => now, random: () => 0.5 });
      expect(sent).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps attributing a late-starting `working` to its own ping instead of resetting the ping budget", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-ds-ka-pending-"));
    try {
      const store = kaStore(dir);
      let now = 5_000_000;
      store.updateTelemetry("p1", telemetry({ lastPlannerCreatedAtMs: now }));
      const deps = { store, sendPing: async () => {}, now: () => now, random: () => 0.5 };
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps);
      now += 195_000;
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps);
      expect(store.getPane("p1")?.keepalive.pingsInCurrentIdle).toBe(1);
      now += 15_000; // agy has not started the reply yet
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps);
      now += 5_000; // now it is working on the ping
      await tickAgyKeepaliveMonitor([idlePane("p1", "working")], deps);
      expect(store.getPane("p1")?.keepalive.pingsInCurrentIdle).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not ping when the model is unknown, and classifies gateway ids with a codename prefix as Claude", async () => {
    expect(classifyKeepaliveModelFamily("neon/claude-sonnet-4")).toBe("claude");
    expect(classifyKeepaliveModelFamily("gemini-4-neon-high")).toBe("gemini-4");
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-ds-ka-model-"));
    try {
      const store = kaStore(dir);
      let now = 5_000_000;
      store.updateTelemetry("p1", telemetry({ model: null, lastPlannerCreatedAtMs: now }));
      const sent: string[] = [];
      const deps = { store, sendPing: async (p: string) => { sent.push(p); }, now: () => now, random: () => 0.5 };
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps);
      now += 195_000;
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps);
      expect(sent).toEqual([]);
      expect(store.getPane("p1")?.keepalive.inactiveReason).toBe("model");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Idle-to-Compact: persists its once-per-stretch marker and retries after a deferred attempt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-ds-ka-idlecompact-"));
    try {
      const store = kaStore(dir, {
        rawUserTailTokens: 20_000,
        keepalive: { enabled: true, intervalsSec: [195], maxPingsPerIdle: 1, minTokensRoi: 120_000, jitterSec: 0, compactOnMaxPings: true },
      });
      let now = 5_000_000;
      store.updateTelemetry("p1", telemetry({ lastPlannerCreatedAtMs: now }));
      const results = [{ ok: false, message: "Deferred compaction: pane input box contains an unsent user draft." }, { ok: true }];
      const calls: number[] = [];
      const deps = {
        store,
        sendPing: async () => {},
        now: () => now,
        random: () => 0.5,
        idleCompact: async () => { calls.push(now); return results[calls.length - 1]; },
      };
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps);
      now += 195_000;
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps); // the single ping
      now += 195_000;
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps); // deferred by a draft
      now += 15_000;
      await tickAgyKeepaliveMonitor([idlePane("p1")], deps); // retried, succeeds
      expect(calls.length).toBe(2);
      store.save(true);

      const reloaded = new AgyFixpackState(dir);
      expect(reloaded.getPane("p1")?.keepalive.idleCompactRequestedAtMs).toBe(now);
      reloaded.updateTelemetry("p1", telemetry({ lastPlannerCreatedAtMs: 5_000_000 }));
      now += 15_000;
      await tickAgyKeepaliveMonitor([idlePane("p1")], { ...deps, store: reloaded });
      expect(calls.length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("config: partial nested updates", () => {
  it("updateConfig shallow-merges autoApproveRules and stopGuard instead of replacing them", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-ds-config-"));
    try {
      const store = new AgyFixpackState(dir);
      store.updateConfig({ autoApproveRules: { allowCommandPrefixes: ["make test"], excludeCommandPrefixes: ["python -c"] } });
      store.updateConfig({ autoApproveRules: { allowCommandPrefixes: ["make lint"] } } as never);
      expect(store.getConfig().autoApproveRules.excludeCommandPrefixes).toEqual(["python -c"]);
      expect(store.getConfig().autoApproveRules.allowCommandPrefixes).toEqual(["make lint"]);
      store.updateConfig({ stopGuard: { verifyCmd: "bun test" } });
      store.updateConfig({ stopGuard: {} } as never);
      expect(store.getConfig().stopGuard.verifyCmd).toBe("bun test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
