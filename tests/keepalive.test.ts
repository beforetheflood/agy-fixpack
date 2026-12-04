import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KEEPALIVE_MARKER_PREFIX,
  type HerdrPane,
  type TokenTelemetry,
} from "../src/shared/types.ts";
import { AgyFixpackState } from "../src/core/state.ts";
import {
  classifyKeepaliveModelFamily,
  estimateKeepalivePingCostTokens,
  tickAgyKeepaliveMonitor,
  warmPaneOnce,
} from "../src/core/keepalive.ts";

function makePane(paneId: string, agent: string | null, status: HerdrPane["agent_status"] = "idle"): HerdrPane {
  return {
    pane_id: paneId,
    workspace_id: "ws-1",
    tab_id: "tab-1",
    title: paneId,
    cwd: "/tmp",
    agent,
    agent_status: status,
  };
}

function makeTelemetry(overrides: Partial<TokenTelemetry> = {}): TokenTelemetry {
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

describe("keepalive: closed-loop state machine, model families, timestamp anchor, and agy-only isolation", () => {
  it("classifies Gemini 4, Claude, unknown, and unsupported pre-Gemini-4 models and estimates ping cost", () => {
    expect(classifyKeepaliveModelFamily("gemini-4-neon-high")).toBe("gemini-4");
    expect(classifyKeepaliveModelFamily("Gemini 4 Hydrogen (Medium)")).toBe("gemini-4");
    expect(classifyKeepaliveModelFamily("claude-sonnet-4-6")).toBe("claude");
    expect(classifyKeepaliveModelFamily("Claude 3.7 Opus")).toBe("claude");
    expect(classifyKeepaliveModelFamily(null)).toBe("unknown");
    expect(classifyKeepaliveModelFamily("")).toBe("unknown");
    expect(classifyKeepaliveModelFamily("gemini-2.5-pro")).toBe("unsupported");
    expect(classifyKeepaliveModelFamily("gemini-3-flash")).toBe("unsupported");
    expect(classifyKeepaliveModelFamily("gpt-4o")).toBe("unsupported");

    expect(estimateKeepalivePingCostTokens(200_000, "gemini-4")).toBe(12_050);
    expect(estimateKeepalivePingCostTokens(200_000, "unknown")).toBe(12_050);
    expect(estimateKeepalivePingCostTokens(200_000, "claude")).toBe(20_000);
    expect(estimateKeepalivePingCostTokens(200_000, "unsupported")).toBeNull();
  });

  it("uses 195s default for Gemini 4, 270s default for Claude, and skips pre-Gemini-4 models", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-ka-models-"));
    try {
      const store = new AgyFixpackState(dir);
      store.updateConfig({
        keepalive: {
          enabled: true,
          intervalsSec: [195],
          maxPingsPerIdle: 5,
          minTokensRoi: 120_000,
          jitterSec: 0, compactOnMaxPings: false,
        },
      });

      const sent: Array<{ paneId: string; text: string }> = [];
      const sendPing = async (paneId: string, text: string): Promise<void> => {
        sent.push({ paneId, text });
      };

      const g4Pane = makePane("pane-g4", "agy", "idle");
      const claudeModelPane = makePane("pane-claude-model", "agy", "idle");
      const g2Pane = makePane("pane-g2", "agy", "idle");
      const g3Pane = makePane("pane-g3", "agy", "idle");
      const nonAgyClaudePane = makePane("pane-non-agy", "claude", "idle");
      const allPanes = [g4Pane, claudeModelPane, g2Pane, g3Pane, nonAgyClaudePane];

      let now = 10_000_000;
      store.updateTelemetry("pane-g4", makeTelemetry({ model: "gemini-4-neon-high", updatedAtMs: now }));
      store.updateTelemetry("pane-claude-model", makeTelemetry({ model: "claude-sonnet-4-6", updatedAtMs: now }));
      store.updateTelemetry("pane-g2", makeTelemetry({ model: "gemini-2.5-pro", updatedAtMs: now }));
      store.updateTelemetry("pane-g3", makeTelemetry({ model: "gemini-3-flash", updatedAtMs: now }));

      await tickAgyKeepaliveMonitor(allPanes, { store, sendPing, now: () => now, random: () => 0.5 });
      expect(store.getPane("pane-g4")?.keepalive.currentIntervalSec).toBe(195);
      expect(store.getPane("pane-claude-model")?.keepalive.currentIntervalSec).toBe(270);
      expect(store.getPane("pane-g2")?.keepalive.nextPingAtMs).toBeNull();
      expect(store.getPane("pane-g3")?.keepalive.nextPingAtMs).toBeNull();

      now += 194_000;
      await tickAgyKeepaliveMonitor(allPanes, { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sent.length).toBe(0);

      now += 1_000;
      await tickAgyKeepaliveMonitor(allPanes, { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sent.map((s) => s.paneId)).toEqual(["pane-g4"]);
      expect(sent[0]?.text.startsWith(KEEPALIVE_MARKER_PREFIX)).toBe(true);

      now += 75_000;
      await tickAgyKeepaliveMonitor(allPanes, { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sent.map((s) => s.paneId)).toEqual(["pane-g4", "pane-claude-model"]);

      const refused = await warmPaneOnce(g2Pane, { store, sendPing, now: () => now });
      expect(refused.ok).toBe(false);
      expect(refused.reason).toMatch(/Gemini 4 and Claude/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("anchors first ping to lastPlannerCreatedAtMs and never pings when that turn is already too old (cold cache)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-ka-anchor-"));
    try {
      const store = new AgyFixpackState(dir);
      store.updateConfig({
        keepalive: {
          enabled: true,
          intervalsSec: [195],
          maxPingsPerIdle: 5,
          minTokensRoi: 120_000,
          jitterSec: 0, compactOnMaxPings: false,
        },
      });

      const sent: string[] = [];
      const sendPing = async (paneId: string): Promise<void> => {
        sent.push(paneId);
      };

      let now = 20_000_000;
      const freshPane = makePane("pane-fresh", "agy", "idle");
      const stalePane = makePane("pane-stale", "agy", "idle");

      store.updateTelemetry(
        "pane-fresh",
        makeTelemetry({ model: "gemini-4-neon-high", lastPlannerCreatedAtMs: now - 150_000, updatedAtMs: now }),
      );
      store.updateTelemetry(
        "pane-stale",
        makeTelemetry({ model: "gemini-4-neon-high", lastPlannerCreatedAtMs: now - 45 * 60_000, updatedAtMs: now }),
      );

      await tickAgyKeepaliveMonitor([freshPane, stalePane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(store.getPane("pane-fresh")?.keepalive.idleSinceMs).toBe(now - 150_000);
      expect(store.getPane("pane-stale")?.keepalive.idleSinceMs).toBe(now - 45 * 60_000);
      expect(store.getPane("pane-stale")?.keepalive.inactiveReason).toBe("cold");
      expect(sent).toEqual([]);

      now += 45_000;
      await tickAgyKeepaliveMonitor([freshPane, stalePane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sent).toEqual(["pane-fresh"]);

      now += 150_000;
      await tickAgyKeepaliveMonitor([freshPane, stalePane], { store, sendPing, now: () => now, random: () => 0.5 });
      // The last turn of pane-stale was 45 min ago: its prompt cache expired long since, so no ping is spent on it.
      expect(sent).toEqual(["pane-fresh"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs full closed-loop transitions: hit keeps 195s -> miss downgrades & holds 120s -> 120s miss aborts -> real turn resets to 195s", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-ka-loop-"));
    try {
      const store = new AgyFixpackState(dir);
      store.updateConfig({
        keepalive: {
          enabled: true,
          intervalsSec: [195],
          maxPingsPerIdle: 5,
          minTokensRoi: 120_000,
          jitterSec: 0, compactOnMaxPings: false,
        },
      });

      const sentAt: number[] = [];
      let now = 30_000_000;
      const sendPing = async (): Promise<void> => {
        sentAt.push(now);
      };

      const pane = makePane("pane-loop", "agy", "idle");

      // Real turn with LOW cacheHitRate (0.15) must NOT skip keepalive
      store.updateTelemetry(
        "pane-loop",
        makeTelemetry({
          usedTokens: 200_000,
          inputTokens: 170_000,
          cacheReadTokens: 30_000,
          cacheHitRate: 0.15,
          lastStepIndex: 10,
          model: "gemini-4-neon-high",
          lastPlannerCreatedAtMs: now,
          updatedAtMs: now,
        }),
      );

      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sentAt.length).toBe(0);

      now += 195_000;
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sentAt.length).toBe(1);

      // Ping #1 HIT -> keeps 195s
      now += 10_000;
      store.updateTelemetry(
        "pane-loop",
        makeTelemetry({
          usedTokens: 202_000,
          inputTokens: 22_000,
          cacheReadTokens: 180_000,
          cacheHitRate: 180_000 / 202_000,
          lastStepIndex: 12,
          model: "gemini-4-neon-high",
          lastPlannerCreatedAtMs: now,
          updatedAtMs: now,
        }),
      );
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(store.getPane("pane-loop")?.keepalive.downgradedTo120s).toBe(false);
      expect(store.getPane("pane-loop")?.keepalive.currentIntervalSec).toBe(195);

      // Ping #2 fires at +195s
      now += 185_000;
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sentAt.length).toBe(2);

      // Ping #2 MISS -> downgrades to 120s
      now += 15_000;
      store.updateTelemetry(
        "pane-loop",
        makeTelemetry({
          usedTokens: 204_000,
          inputTokens: 184_000,
          cacheReadTokens: 20_000,
          cacheHitRate: 20_000 / 204_000,
          lastStepIndex: 14,
          model: "gemini-4-neon-high",
          lastPlannerCreatedAtMs: now,
          updatedAtMs: now,
        }),
      );
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(store.getPane("pane-loop")?.keepalive.downgradedTo120s).toBe(true);
      expect(store.getPane("pane-loop")?.keepalive.currentIntervalSec).toBe(120);

      // Persists across store reload
      const reloaded = new AgyFixpackState(dir);
      expect(reloaded.getPane("pane-loop")?.keepalive.downgradedTo120s).toBe(true);
      expect(reloaded.getPane("pane-loop")?.keepalive.currentIntervalSec).toBe(120);

      // Ping #3 fires at 120s after Ping #2
      now += 105_000;
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sentAt.length).toBe(3);

      // Ping #3 HIT -> holds 120s
      now += 10_000;
      store.updateTelemetry(
        "pane-loop",
        makeTelemetry({
          usedTokens: 206_000,
          inputTokens: 26_000,
          cacheReadTokens: 180_000,
          cacheHitRate: 180_000 / 206_000,
          lastStepIndex: 16,
          model: "gemini-4-neon-high",
          lastPlannerCreatedAtMs: now,
          updatedAtMs: now,
        }),
      );
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(store.getPane("pane-loop")?.keepalive.downgradedTo120s).toBe(true);
      expect(store.getPane("pane-loop")?.keepalive.currentIntervalSec).toBe(120);

      // Ping #4 fires at 120s after Ping #3
      now += 110_000;
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sentAt.length).toBe(4);

      // Ping #4 MISS while downgraded -> aborts stretch
      now += 10_000;
      store.updateTelemetry(
        "pane-loop",
        makeTelemetry({
          usedTokens: 208_000,
          inputTokens: 198_000,
          cacheReadTokens: 10_000,
          cacheHitRate: 10_000 / 208_000,
          lastStepIndex: 18,
          model: "gemini-4-neon-high",
          lastPlannerCreatedAtMs: now,
          updatedAtMs: now,
        }),
      );
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(store.getPane("pane-loop")?.keepalive.abortedByCold120s).toBe(true);
      expect(store.getPane("pane-loop")?.keepalive.nextPingAtMs).toBeNull();

      // Advance 600s -> no 5th ping
      now += 600_000;
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sentAt.length).toBe(4);

      // Real user turn resets back to 195s
      store.updateTelemetry(
        "pane-loop",
        makeTelemetry({
          usedTokens: 220_000,
          inputTokens: 50_000,
          cacheReadTokens: 170_000,
          cacheHitRate: 170_000 / 220_000,
          lastStepIndex: 20,
          model: "gemini-4-neon-high",
          lastPlannerCreatedAtMs: now,
          updatedAtMs: now,
        }),
      );
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(store.getPane("pane-loop")?.keepalive.abortedByCold120s).toBe(false);
      expect(store.getPane("pane-loop")?.keepalive.downgradedTo120s).toBe(false);
      expect(store.getPane("pane-loop")?.keepalive.pingsInCurrentIdle).toBe(0);
      expect(store.getPane("pane-loop")?.keepalive.currentIntervalSec).toBe(195);

      now += 195_000;
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sentAt.length).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces ROI gate, custom intervals, 5-ping cap, self-ping grace window, and working reset", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-ka-cap-"));
    try {
      const store = new AgyFixpackState(dir);
      store.updateConfig({
        keepalive: {
          enabled: true,
          intervalsSec: [270, 870],
          maxPingsPerIdle: 5,
          minTokensRoi: 120_000,
          jitterSec: 0, compactOnMaxPings: false,
        },
      });

      const sent: Array<{ paneId: string; text: string }> = [];
      const sendPing = async (paneId: string, text: string): Promise<void> => {
        sent.push({ paneId, text });
      };

      const agyPane = makePane("pane-agy", "agy", "idle");
      const claudePane = makePane("pane-claude", "claude", "idle");

      let now = 1_000_000;
      store.updateTelemetry("pane-agy", makeTelemetry({ usedTokens: 80_000, lastStepIndex: 4, updatedAtMs: now }));
      await tickAgyKeepaliveMonitor([agyPane, claudePane], { store, sendPing, now: () => now, random: () => 0.5 });
      now += 300_000;
      await tickAgyKeepaliveMonitor([agyPane, claudePane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sent.length).toBe(0);

      store.updateTelemetry("pane-agy", makeTelemetry({ usedTokens: 150_000, lastStepIndex: 11, updatedAtMs: now }));
      await tickAgyKeepaliveMonitor([agyPane, claudePane], { store, sendPing, now: () => now, random: () => 0.5 });
      now += 270_000;
      await tickAgyKeepaliveMonitor([agyPane, claudePane], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(sent.length).toBe(1);

      now += 5_000;
      await tickAgyKeepaliveMonitor([makePane("pane-agy", "agy", "working")], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(store.getPane("pane-agy")?.keepalive.pingsInCurrentIdle).toBe(1);

      for (let i = 0; i < 6; i += 1) {
        now += 870_000;
        await tickAgyKeepaliveMonitor([agyPane, claudePane], { store, sendPing, now: () => now, random: () => 0.5 });
      }
      expect(sent.length).toBe(5);
      expect(sent.every((s) => s.paneId === "pane-agy")).toBe(true);

      now += 60_000;
      await tickAgyKeepaliveMonitor([makePane("pane-agy", "agy", "working")], { store, sendPing, now: () => now, random: () => 0.5 });
      expect(store.getPane("pane-agy")?.keepalive.pingsInCurrentIdle).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // agy 1.5.23: any command running longer than ~10 s becomes a background task; herdr keeps reporting `working`
  // while the model has ended its turn and only waits. Screens captured from a real pane.
  const WAITING_SCREEN = [
    "  Started sleep 150 && echo BGDONE in the background. I'll report the output once it finishes.",
    "────────────────────────────",
    ">",
    "────────────────────────────",
    "  ● [19:46:59] sleep 150 && echo BGDONE running",
    "────────────────────────────",
    "? for shortcuts                       Gemini 4 Hydrogen · low · 1 task(s) · /tasks",
    "Gemini 4 Hydrogen (Low) · ░░░░░░░░░░ 11.3k/360k (3%) · tasks:1 · 29.0 tok/s",
  ].join("\n");
  const GENERATING_SCREEN = [
    "> [AGY_FIXPACK_KEEPALIVE:probe] Reply exactly: OK",
    "⣷  Working...",
    "────────────────────────────",
    ">",
    "────────────────────────────",
    "  ● [19:46:59] sleep 150 && echo BGDONE running",
  ].join("\n");

  it("pings a `working` pane that only waits for a background task, timed from the last model request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-ka-bg-"));
    try {
      const store = new AgyFixpackState(dir);
      store.updateConfig({
        keepalive: { enabled: true, intervalsSec: [195], maxPingsPerIdle: 8, minTokensRoi: 120_000, jitterSec: 0, compactOnMaxPings: false },
      });
      const pane = makePane("pane-bg", "agy", "working");
      const lastRequest = 10_000_000;
      store.updateTelemetry("pane-bg", makeTelemetry({ lastPlannerCreatedAtMs: lastRequest, updatedAtMs: lastRequest }));
      const sent: string[] = [];
      let screen = WAITING_SCREEN;
      const deps = (now: number) => ({
        store,
        now: () => now,
        random: () => 0.5,
        sendPing: async (_p: string, text: string) => { sent.push(text); },
        readScreen: async () => screen,
      });

      // Right after the model's last request: could still be mid-turn, no ping and the stretch is not anchored.
      await tickAgyKeepaliveMonitor([pane], deps(lastRequest + 10_000));
      expect(sent).toEqual([]);
      // Waiting, but the interval since the last request has not passed yet.
      await tickAgyKeepaliveMonitor([pane], deps(lastRequest + 120_000));
      expect(sent).toEqual([]);
      expect(store.getPane("pane-bg")?.keepalive.idleSinceMs).toBe(lastRequest);
      // 195 s after the last request: ping although herdr still says `working`.
      await tickAgyKeepaliveMonitor([pane], deps(lastRequest + 196_000));
      expect(sent.length).toBe(1);
      expect(sent[0]).toContain(KEEPALIVE_MARKER_PREFIX);

      // The model turn spinner is up (the model is being called): never type into it.
      screen = GENERATING_SCREEN;
      store.updateTelemetry("pane-bg", makeTelemetry({ lastPlannerCreatedAtMs: lastRequest, updatedAtMs: lastRequest + 500_000 }));
      await tickAgyKeepaliveMonitor([pane], deps(lastRequest + 500_000));
      expect(sent.length).toBe(1);
      expect(store.getPane("pane-bg")?.keepalive.inactiveReason).toBe("busy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an unreadable screen or no known request time keeps a `working` pane unpinged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-ka-bg2-"));
    try {
      const store = new AgyFixpackState(dir);
      store.updateConfig({
        keepalive: { enabled: true, intervalsSec: [195], maxPingsPerIdle: 8, minTokensRoi: 120_000, jitterSec: 0, compactOnMaxPings: false },
      });
      const pane = makePane("pane-bg2", "agy", "working");
      const sent: string[] = [];
      const sendPing = async (_p: string, t: string) => { sent.push(t); };
      store.updateTelemetry("pane-bg2", makeTelemetry({ lastPlannerCreatedAtMs: 1_000, updatedAtMs: 1_000 }));
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => 300_000, readScreen: async () => null });
      store.updateTelemetry("pane-bg2", makeTelemetry({ lastPlannerCreatedAtMs: null, updatedAtMs: 1_000 }));
      await tickAgyKeepaliveMonitor([pane], { store, sendPing, now: () => 600_000, readScreen: async () => WAITING_SCREEN });
      expect(sent).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Idle-to-Compact: compacts once after max pings plus one interval, only when enabled", async () => {
    for (const enabled of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-ka-idlecompact-"));
      try {
        const store = new AgyFixpackState(dir);
        store.updateConfig({
          keepalive: { enabled: true, intervalsSec: [195], maxPingsPerIdle: 2, minTokensRoi: 120_000, jitterSec: 0, compactOnMaxPings: enabled },
        });
        const pane = makePane("pane-ic", "agy", "idle");
        let now = 50_000_000;
        store.updateTelemetry("pane-ic", makeTelemetry({ model: "gemini-4-neon-high", updatedAtMs: now }));
        const compacted: string[] = [];
        const deps = {
          store,
          sendPing: async () => {},
          now: () => now,
          random: () => 0.5,
          idleCompact: async (p: { pane_id: string }) => { compacted.push(p.pane_id); },
        };
        await tickAgyKeepaliveMonitor([pane], deps);
        for (let i = 0; i < 2; i += 1) {
          now += 195_000;
          await tickAgyKeepaliveMonitor([pane], deps);
        }
        expect(store.getPane("pane-ic")!.keepalive.pingsInCurrentIdle).toBe(2);
        now += 100_000; // not yet a full interval after the last ping
        await tickAgyKeepaliveMonitor([pane], deps);
        expect(compacted).toEqual([]);
        now += 100_000;
        await tickAgyKeepaliveMonitor([pane], deps);
        now += 400_000;
        await tickAgyKeepaliveMonitor([pane], deps);
        expect(compacted).toEqual(enabled ? ["pane-ic"] : []); // at most once per idle stretch
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("Idle-to-Compact is off by default and runs at once (when enabled) after keepalive aborted on a cold cache", async () => {
    expect(new AgyFixpackState(join(tmpdir(), "agy-fixpack-ka-default-unused"), { persist: false }).getConfig().keepalive.compactOnMaxPings).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-ka-idlecompact-cold-"));
    try {
      const store = new AgyFixpackState(dir);
      store.updateConfig({
        keepalive: { enabled: true, intervalsSec: [195], maxPingsPerIdle: 5, minTokensRoi: 120_000, jitterSec: 0, compactOnMaxPings: true },
      });
      const pane = makePane("pane-cold", "agy", "idle");
      let now = 60_000_000;
      store.updateTelemetry("pane-cold", makeTelemetry({ model: "gemini-4-neon-high", updatedAtMs: now }));
      const compacted: string[] = [];
      const deps = {
        store,
        sendPing: async () => {},
        now: () => now,
        random: () => 0.5,
        idleCompact: async (p: { pane_id: string }) => { compacted.push(p.pane_id); },
      };
      await tickAgyKeepaliveMonitor([pane], deps);
      now += 195_000;
      await tickAgyKeepaliveMonitor([pane], deps);
      expect(store.getPane("pane-cold")!.keepalive.pingsInCurrentIdle).toBe(1);
      // The ping missed the cache twice: keepalive gave up for this idle stretch.
      store.getPane("pane-cold")!.keepalive.abortedByCold120s = true;
      // A cold cache is not worth waiting another interval for: compact on the next tick.
      now += 15_000;
      await tickAgyKeepaliveMonitor([pane], deps);
      expect(store.getPane("pane-cold")!.keepalive.inactiveReason).toBe("cold");
      expect(compacted).toEqual(["pane-cold"]);
      now += 400_000;
      await tickAgyKeepaliveMonitor([pane], deps);
      expect(compacted).toEqual(["pane-cold"]); // at most once per idle stretch
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
