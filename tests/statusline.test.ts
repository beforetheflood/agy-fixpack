import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgyFixpackState } from "../src/core/state.ts";
// @ts-expect-error zero-dep ESM statusline hook script
import { formatQuotaSummary, formatStatusLine, stripAnsi, updateDailyStats } from "../src/hooks/agy-statusline.mjs";
import {
  agySettingsFilePath,
  getStatusLineInstallStatus,
  installAgyFixpackStatusLine,
  uninstallAgyFixpackStatusLine,
} from "../src/core/agy-binding.ts";

const STATUSLINE_SCRIPT = resolve(import.meta.dir, "..", "src", "hooks", "agy-statusline.mjs");

function runStatusLineSubprocess(args: string[], stdinText: string, envOverrides?: Record<string, string>) {
  return spawnSync("node", [STATUSLINE_SCRIPT, ...args], {
    input: stdinText,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, ...envOverrides },
  });
}

describe("statusline: responsive HUD, daily stats, quota & settings.json backup/restore", () => {
  it("formats dynamic quota buckets cleanly (5h, weekly, 24h, ISO reset_time, skipping disabled buckets)", () => {
    const nowMs = Date.parse("2026-11-29T12:00:00Z");
    const summary = formatQuotaSummary(
      {
        five_hour: { remaining_fraction: 0.82, reset_in_seconds: 8040 },
        weekly: { remaining_fraction: 0.94, reset_time: "2026-12-05T12:00:00Z" },
        disabled_bucket: { remaining_fraction: 0.1, disabled: true },
      },
      { nowMs },
    );
    expect(summary).toBe("5h 82% (2h14m) · wk 94% (6d)");

    const compact = formatQuotaSummary(
      {
        five_hour: { remaining_fraction: 0.82, reset_in_seconds: 8040 },
        weekly: { remaining_fraction: 0.94, reset_in_seconds: 518400 },
      },
      { nowMs, compact: true, maxBuckets: 1 },
    );
    expect(compact).toBe("5h 82%");

    // Real agy per-pool buckets (gemini-5h, gemini-weekly, 3p-5h, 3p-weekly) preserve distinct pool prefixes
    // and prioritize the active model's pool first instead of colliding into duplicate "5h" labels!
    const multiPoolGem = formatQuotaSummary(
      {
        "gemini-5h": { remaining_fraction: 1.0 },
        "gemini-weekly": { remaining_fraction: 1.0 },
        "3p-5h": { remaining_fraction: 0.74, reset_in_seconds: 8760 },
        "3p-weekly": { remaining_fraction: 0.5, disabled: true },
      },
      { nowMs, modelLabel: "Gemini 4 Neon (High)" },
    );
    expect(multiPoolGem).toBe("Gem-5h 100% · Gem-wk 100% · 3P-5h 74% (2h26m)");

    const multiPoolClaude = formatQuotaSummary(
      {
        "gemini-5h": { remaining_fraction: 1.0 },
        "gemini-weekly": { remaining_fraction: 1.0 },
        "3p-5h": { remaining_fraction: 0.74, reset_in_seconds: 8760 },
      },
      { nowMs, modelLabel: "Claude Sonnet 4.6", compact: true, maxBuckets: 1 },
    );
    expect(multiPoolClaude).toBe("3P-5h 74%");
  });

  // The payload sequence agy 1.5.23 sent for 4 requests in 3 turns (captured from a real session): usage arrives once
  // per finished request and repeats on later redraws; `total_input_tokens` is NOT the sum of the requests' input.
  it("counts each request once: session and day cache rates are token-weighted over the requests", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-sl-daily-"));
    try {
      const baseMs = Date.parse("2026-12-03T13:45:50Z");
      const cw = (totIn: number, totOut: number, cur: [number, number, number] | null) => ({
        total_input_tokens: totIn,
        total_output_tokens: totOut,
        context_window_size: 1_048_576,
        current_usage: cur ? { input_tokens: cur[0], output_tokens: cur[2], cache_creation_input_tokens: 0, cache_read_input_tokens: cur[1] } : null,
      });
      const seq: Array<[string, ReturnType<typeof cw>]> = [
        ["working", cw(0, 0, null)],
        ["working", cw(15_827, 494, [10_956, 0, 494])],
        ["idle", cw(15_827, 494, [10_956, 0, 494])],
        ["working", cw(15_827, 494, [10_956, 0, 494])],
        ["working", cw(16_397, 545, [2_638, 8_907, 51])],
        ["idle", cw(19_416, 1_020, [6_022, 11_451, 475])],
        ["working", cw(19_416, 1_020, [6_022, 11_451, 475])],
        ["idle", cw(19_948, 1_034, [2_600, 15_424, 14])],
      ];
      let last: ReturnType<typeof updateDailyStats> | null = null;
      seq.forEach(([state, context_window], i) => {
        // Every payload is redrawn several times (300 ms refreshes): never double-counted.
        for (let r = 0; r < 3; r += 1) {
          last = updateDailyStats({ conversation_id: "conv-1", agent_state: state, context_window }, { stateDir: tmp, nowMs: baseMs + i * 1_000 + r * 300 });
        }
      });
      const uncached = 10_956 + 2_638 + 6_022 + 2_600;
      const cached = 0 + 8_907 + 11_451 + 15_424;
      expect(last!.sessionRequests).toBe(4);
      expect(last!.sessionCacheHitRate).toBeCloseTo(cached / (cached + uncached), 6);
      expect(last!.todayCacheHitRate).toBeCloseTo(cached / (cached + uncached), 6);
      expect(last!.todayTotalTokens).toBe(uncached + cached + 494 + 51 + 475 + 14);

      // A second conversation the same day: the day rate covers both, each session rate only its own requests.
      const other = updateDailyStats(
        { conversation_id: "conv-2", agent_state: "idle", context_window: cw(1_000, 100, [1_000, 9_000, 100]) },
        { stateDir: tmp, nowMs: baseMs + 20_000 },
      );
      expect(other.sessionCacheHitRate).toBeCloseTo(0.9, 6);
      expect(other.todayCacheHitRate).toBeCloseTo((cached + 9_000) / (cached + uncached + 10_000), 6);

      // The next day: today's figures start over, a resumed session keeps its own rate and its counted request.
      const nextDay = updateDailyStats(
        { conversation_id: "conv-1", agent_state: "idle", context_window: cw(19_948, 1_034, [2_600, 15_424, 14]) },
        { stateDir: tmp, nowMs: baseMs + 86_400_000 },
      );
      expect(nextDay.todayTotalTokens).toBe(0);
      expect(nextDay.todayCacheHitRate).toBeNull();
      expect(nextDay.sessionRequests).toBe(4);
      expect(nextDay.sessionCacheHitRate).toBeCloseTo(cached / (cached + uncached), 6);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  it("adapts cleanly across 3 terminal width breakpoints (>=110, 80-109, <80), 3 presets, custom 100k-450k cap, NO_COLOR, and Tier-2 state", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-sl-layout-"));
    try {
      mkdirSync(join(tmp, "agy-fixpack"), { recursive: true });
      writeFileSync(
        join(tmp, "agy-fixpack", "config.json"),
        JSON.stringify({
          contextCap: 200_000,
          keepalive: { enabled: true },
          statusline: { enabled: true, preset: "balanced", stackWithDefault: false, showDailyStats: true, showQuota: true, showTier2Status: true },
        }),
      );
      // Produce state.json through the real daemon-side store (never a hand-written fixture: that is how a schema mismatch once went unnoticed).
      const store = new AgyFixpackState(tmp);
      store.observePaneSession("pane-1", "conv-hud", join(tmp, "t1.jsonl"), tmp);
      store.observePaneSession("pane-1", "conv-hud-gen2", join(tmp, "t2.jsonl"), tmp);
      store.getPane("pane-1")!.generation = 2;
      store.getPane("pane-1")!.keepalive.currentIntervalSec = 195;
      store.recordDaemonHeartbeat(15_000);
      store.save(true);

      const basePayload = {
        conversation_id: "conv-hud-gen2",
        model: { display_name: "Gemini 4 Neon", effort: "high" },
        agent_state: "working",
        subagents: 1,
        task_count: 2,
        cost: { total_cost_usd: 0.42, total_api_duration_ms: 2_000 },
        context_window: {
          context_window_size: 1_000_000,
          total_input_tokens: 20_000,
          total_output_tokens: 200,
          current_usage: { input_tokens: 20_000, output_tokens: 200, cache_read_input_tokens: 130_000, cache_creation_input_tokens: 0 },
        },
        quota: {
          five_hour: { remaining_fraction: 0.82, reset_in_seconds: 8040 },
          weekly: { remaining_fraction: 0.94, reset_in_seconds: 518400 },
        },
      };

      // 1. Wide (>= 110 cols): 2-line HUD with custom 200k cap (150k/200k = 75%), Tier-2 KA 195s, ANSI colors
      const wide = formatStatusLine({ ...basePayload, terminal_width: 130 }, { stateDir: tmp, noColor: false });
      const wideLines = wide.split("\n");
      expect(wideLines.length).toBe(2);
      expect(wide).toContain("\x1B["); // ANSI present when noColor: false
      const widePlain = stripAnsi(wide);
      expect(widePlain).toContain("Gemini 4 Neon (high)");
      expect(widePlain).toContain("150k/200k (75%)");
      // No TPS: agy sends usage once per finished request with no timing, and output_tokens include hidden thinking.
      expect(widePlain).not.toContain("tok/s");
      // One request so far: the session cache rate is that request's (130k of 150k prompt tokens cached).
      expect(widePlain).toContain("Cache 87%");
      expect(widePlain).toContain("5h 82% (2h14m)");
      expect(widePlain).not.toContain("Gen #");
      expect(widePlain).toContain("KA 195s");
      for (const l of wideLines) expect(stripAnsi(l).length).toBeLessThanOrEqual(130);

      // 2. Mid (80-109 cols): compact 2-line HUD fitting <= 90 cols
      const mid = formatStatusLine({ ...basePayload, terminal_width: 90 }, { stateDir: tmp, noColor: true });
      const midLines = mid.split("\n");
      expect(midLines.length).toBe(2);
      expect(mid).not.toContain("\x1B[");
      for (const l of midLines) expect(l.length).toBeLessThanOrEqual(90);

      // 3. Narrow (< 80 cols): clean 1-line HUD fitting <= 72 cols
      const narrow = formatStatusLine({ ...basePayload, terminal_width: 72 }, { stateDir: tmp, noColor: true });
      expect(narrow.includes("\n")).toBe(false);
      expect(narrow.length).toBeLessThanOrEqual(72);
      expect(narrow).toContain("150k/200k");

      // 4. `compact` preset forces 1-line even on wide terminal
      const compactPreset = formatStatusLine(
        { ...basePayload, terminal_width: 140 },
        { stateDir: tmp, noColor: true, statuslineOverrides: { preset: "compact" } },
      );
      expect(compactPreset.includes("\n")).toBe(false);

      // 5. `full` preset shows cost on wide terminal
      const fullPreset = formatStatusLine(
        { ...basePayload, terminal_width: 150 },
        { stateDir: tmp, noColor: true, statuslineOverrides: { preset: "full" } },
      );
      expect(fullPreset).toContain("$0.42");

      // 6. Real node subprocess test (valid JSON + malformed stdin both exit 0)
      const proc = runStatusLineSubprocess(
        ["--state-dir", tmp],
        JSON.stringify({ ...basePayload, terminal_width: 120 }),
        { NO_COLOR: "1" },
      );
      expect(proc.status).toBe(0);
      expect(proc.stdout).toContain("150k/200k");
      expect(proc.stdout).not.toContain("\x1B[");

      const badProc = runStatusLineSubprocess(["--state-dir", tmp], "{not-json", { NO_COLOR: "1" });
      expect(badProc.status).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("renders high-contrast semantic ANSI colors on Row 2 (not washed-out dim+gray) and preserves ANSI on truncation", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-sl-color-"));
    try {
      mkdirSync(join(tmp, "agy-fixpack"), { recursive: true });
      writeFileSync(
        join(tmp, "agy-fixpack", "config.json"),
        JSON.stringify({
          contextCap: 400_000,
          keepalive: { enabled: true },
          statusline: { enabled: true, preset: "full", showDailyStats: true, showQuota: true, showTier2Status: true },
        }),
      );

      const payload = {
        conversation_id: "conv-color",
        model: { display_name: "Gemini 4 Neon", effort: "high" },
        agent_state: "idle",
        terminal_width: 140,
        context_window: {
          context_window_size: 1_000_000,
          total_input_tokens: 17_000,
          total_output_tokens: 100,
          current_usage: { input_tokens: 17_000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
        quota: {
          "gemini-5h": { remaining_fraction: 0.68, reset_in_seconds: 5940 },
          "gemini-weekly": { remaining_fraction: 0.32, reset_in_seconds: 342_000 },
          "3p-5h": { remaining_fraction: 1.0 },
          "3p-weekly": { remaining_fraction: 0.12, reset_in_seconds: 86_400 },
        },
      };

      const colored = formatStatusLine(payload, { stateDir: tmp, noColor: false });
      const [row1, row2] = colored.split("\n");
      expect(row1).toContain("\x1B[1m\x1B[96mGemini 4 Neon (high)\x1B[0m");
      // Row 2 must NOT be wrapped in dim+gray
      expect(row2.startsWith("\x1B[2m\x1B[90m")).toBe(false);
      // Today value in brightWhite, active Gem pool label in cyan, traffic-light pcts (68% green, 32% yellow, 12% bold red); no daemon heartbeat -> Tier2 offline (never a fake "KA ready")
      expect(row2).toContain("\x1B[97m17.1k tok\x1B[0m");
      expect(row2).toContain("\x1B[36mGem-5h\x1B[0m \x1B[32m68%\x1B[0m");
      expect(row2).toContain("\x1B[36mGem-wk\x1B[0m \x1B[33m32%\x1B[0m");
      expect(row2).toContain("\x1B[37m3P-wk\x1B[0m \x1B[1m\x1B[31m12%\x1B[0m");
      expect(row2).toContain("\x1B[94mTier2:\x1B[0m \x1B[90moffline\x1B[0m");

      // Truncated wide line (e.g. 110 cols) still preserves ANSI colors and closes cleanly with reset
      const truncated = formatStatusLine({ ...payload, terminal_width: 110 }, { stateDir: tmp, noColor: false });
      const [, truncRow2] = truncated.split("\n");
      expect(stripAnsi(truncRow2).length).toBeLessThanOrEqual(110);
      expect(truncRow2).toContain("\x1B[36mGem-5h\x1B[0m");
      expect(truncRow2.endsWith("\x1B[0m…") || !truncRow2.endsWith("…")).toBe(true);

      // NO_COLOR strips all ANSI
      const plain = formatStatusLine(payload, { stateDir: tmp, noColor: true });
      expect(plain).not.toContain("\x1B[");
      expect(plain).toContain("Today 17.1k tok · Quota Gem-5h 68% (1h39m) · Gem-wk 32% (3d23h) · 3P-5h 100% · 3P-wk 12% (1d) · Tier2: offline");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("agy-binding installs/backs up/restores settings.json statusLine without touching verbosity, showThinking, or other keys", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-settings-"));
    try {
      const home = join(tmp, "home");
      const stateDir = join(tmp, "state");
      const settingsPath = agySettingsFilePath(home);
      mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });

      // Pre-existing user settings with custom statusLine, verbosity, and showThinking
      const origUserStatusLine = { type: "command", command: "echo my-custom-hud", enabled: true };
      writeFileSync(
        settingsPath,
        JSON.stringify(
          {
            verbosity: "normal",
            showThinking: false,
            theme: "dark",
            statusLine: origUserStatusLine,
          },
          null,
          2,
        ),
      );

      // 1. Install backs up previous custom statusLine and leaves verbosity/showThinking/theme untouched
      const inst = installAgyFixpackStatusLine({ home, stateDir, stackWithDefault: true });
      expect(inst.status.installed).toBe(true);
      expect(inst.status.stackWithDefault).toBe(true);
      expect(inst.status.command).toContain("agy-statusline.mjs");
      expect(inst.hadPrevious).toBe(true);
      expect(inst.previousValue).toEqual(origUserStatusLine);

      const written = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      expect(written.verbosity).toBe("normal");
      expect(written.showThinking).toBe(false);
      expect(written.theme).toBe("dark");
      expect((written.statusLine as Record<string, unknown>).stack_with_default).toBe(true);

      // 2. Re-install (updating stackWithDefault -> false) does NOT report managed entry as previous user config
      const inst2 = installAgyFixpackStatusLine({ home, stateDir, stackWithDefault: false });
      expect(inst2.hadPrevious).toBe(false);
      expect(inst2.status.stackWithDefault).toBe(false);

      // 3. Uninstall restores the backed-up custom statusLine verbatim
      const un1 = uninstallAgyFixpackStatusLine({ home, hadPrevious: inst.hadPrevious, previousValue: inst.previousValue });
      expect(un1.restored).toBe(true);
      expect(un1.removed).toBe(false);
      expect(un1.status.installed).toBe(false);
      const afterRestore = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      expect(afterRestore.statusLine).toEqual(origUserStatusLine);
      expect(afterRestore.verbosity).toBe("normal");
      expect(afterRestore.showThinking).toBe(false);

      // 4. Clean install without previous -> uninstall removes statusLine key cleanly
      delete afterRestore.statusLine;
      writeFileSync(settingsPath, JSON.stringify(afterRestore, null, 2));
      const cleanInst = installAgyFixpackStatusLine({ home, stateDir });
      expect(cleanInst.hadPrevious).toBe(false);
      expect(getStatusLineInstallStatus(home).installed).toBe(true);

      const cleanUn = uninstallAgyFixpackStatusLine({ home });
      expect(cleanUn.removed).toBe(true);
      expect(cleanUn.restored).toBe(false);
      expect(getStatusLineInstallStatus(home).installed).toBe(false);
      const afterClean = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      expect(afterClean.statusLine).toBeUndefined();
      expect(afterClean.verbosity).toBe("normal");

      // 5. Corrupt settings.json throws instead of clobbering
      writeFileSync(settingsPath, "{ broken", "utf8");
      expect(() => installAgyFixpackStatusLine({ home, stateDir })).toThrow(/Refusing to modify unparseable/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Tier-2 badge reflects real daemon liveness and pane ownership", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fp-sl-t2-"));
    try {
      mkdirSync(join(tmp, "agy-fixpack"), { recursive: true });
      writeFileSync(join(tmp, "agy-fixpack", "config.json"), JSON.stringify({ keepalive: { enabled: true }, statusline: { preset: "full", showTier2Status: true } }));
      const payload = { conversation_id: "conv-x", model: { display_name: "M" }, terminal_width: 160, context_window: { context_window_size: 1_000_000, total_input_tokens: 1000 } };
      const line = () => stripAnsi(formatStatusLine(payload, { stateDir: tmp, noColor: true }));
      // no daemon at all
      expect(line()).toContain("Tier2: offline");
      expect(line()).not.toContain("KA ready");
      // live daemon, but it does not manage this conversation
      const store = new AgyFixpackState(tmp);
      store.observePaneSession("other", "conv-other", join(tmp, "o.jsonl"), tmp);
      store.recordDaemonHeartbeat(15_000);
      store.save(true);
      expect(line()).toContain("Tier2: not managing this pane");
      // inside a herdr pane the daemon has not ticked yet: it will take the pane over, so no "not managing"
      const prevPane = process.env.HC_TERMINAL_ID;
      process.env.HC_TERMINAL_ID = "t2b";
      try {
        expect(line()).toContain("Tier2: syncing…");
        expect(line()).not.toContain("not managing");
      } finally {
        if (prevPane === undefined) delete process.env.HC_TERMINAL_ID;
        else process.env.HC_TERMINAL_ID = prevPane;
      }
      // live daemon managing this conversation, KA downgraded to 120s
      store.observePaneSession("mine", "conv-x", join(tmp, "x.jsonl"), tmp);
      store.getPane("mine")!.keepalive.downgradedTo120s = true;
      store.recordDaemonHeartbeat(15_000);
      store.save(true);
      expect(line()).toContain("Tier2: KA");
      expect(line()).toContain("KA 120s");
      // stale heartbeat -> offline even though panes exist
      store.recordDaemonHeartbeat(15_000, Date.now() - 10 * 60_000);
      store.save(true);
      expect(line()).toContain("Tier2: offline");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
