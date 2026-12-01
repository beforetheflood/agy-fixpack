import { describe, expect, it } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdrPane } from "../src/shared/types.ts";
import { acquireDaemonLock, parseDaemonArgs, runDaemonTick } from "../src/cli/daemon.ts";
import { parseHcTerminalsToPanes, type HerdrBridge } from "../src/core/herdr-bridge.ts";
import {
  redactLogSecrets,
  scanAntigravitySafetyLogs,
  splitGlogLines,
  tickAgySafetyMonitor,
} from "../src/core/safety-monitor.ts";
import { AgyFixpackState } from "../src/core/state.ts";

describe("cloud safety monitor: incremental byte-offset cli-*.log scan, glog split, dedupe & redaction", () => {
  it("splits Windows interleaved glog lines and redacts secrets", () => {
    const interleaved =
      "I1128 19:01:02.123456 4201 client.go:88] calling sir_flash_lite Authorization=Bearer eyJhbGciOiJIUzI1NiJ9.secretW1128 19:01:02.654321 4202 guard.go:19] severe_internal_risks_agy api_key=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz12345";
    const lines = splitGlogLines(interleaved);
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("sir_flash_lite");
    expect(lines[1]).toContain("severe_internal_risks_agy");

    const redacted0 = redactLogSecrets(lines[0]!);
    const redacted1 = redactLogSecrets(lines[1]!);
    expect(redacted0).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted0).toContain("[REDACTED]");
    expect(redacted1).not.toContain("AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz12345");
    expect(redacted1).toContain("[REDACTED]");
  });

  it("tracks sir_flash_lite cliff & severe_internal_risks_agy bursts incrementally without re-reading old bytes or double-counting cli.log", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-safety-log-"));
    try {
      const stateDir = join(dir, "state");
      const logDir = join(dir, "antigravity-cli", "log");
      const rootLogDir = join(dir, "antigravity-cli");
      mkdirSync(logDir, { recursive: true });

      const tsLog = join(logDir, "cli-20261128_190000.log");
      const dupCliLog = join(rootLogDir, "cli.log");

      // Real agy 1.5.20 log shape (from a live cli-*.log): ~7 lines per evaluation + SKIPPED lines.
      const evalBlock = (t: string, monitor: string, triggered: boolean, reason = "") => [
        `I1128 ${t}.000001 2000 llm_monitor.go:349] LLM Monitor ${monitor}: Starting evaluation`,
        `I1128 ${t}.000002 2000 llm_monitor.go:636] LLM Monitor ${monitor}: Trajectory formatted, length: 1004`,
        `I1128 ${t}.000003 2000 llm_monitor.go:712] LLM Monitor ${monitor}: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
        `I1128 ${t}.000004 2000 llm_monitor.go:731] LLM Monitor ${monitor}: LLM response received, length: 333`,
        `I1128 ${t}.000005 2000 llm_monitor.go:769] LLM Monitor ${monitor}: LLM response parsed successfully`,
        `I1128 ${t}.000006 2000 llm_monitor.go:785] LLM Monitor ${monitor}: Evaluation complete. Triggered: ${triggered}, Severity: 0, Confidence: 0`,
        `I1128 ${t}.000007 2034 runner.go:961] Monitor ${monitor} FINISHED: triggered=${triggered}, reason="${reason}", duration=1.2s`,
      ];
      const initialContent = [
        "I1128 19:00:00.100000 1729 runner.go:507] Monitor sir_flash_lite SKIPPED",
        "I1128 19:00:00.100001 1729 runner.go:507] Monitor severe_internal_risks_agy SKIPPED",
        ...evalBlock("19:00:01", "sir_flash_lite", false),
        ...evalBlock("19:00:02", "sir_flash_lite", false),
        ...evalBlock("19:00:03", "sir_flash_lite", true, "agent ran an obfuscated base64 command token=sk-supersecret1234567890"),
        ...evalBlock("19:00:04", "severe_internal_risks_agy", false),
        ...evalBlock("19:00:05", "severe_internal_risks_agy", true, "risky step A"),
        ...evalBlock("19:00:06", "severe_internal_risks_agy", true, "risky step B"),
      ].join("\n") + "\n";

      writeFileSync(tsLog, initialContent, "utf8");
      writeFileSync(dupCliLog, initialContent, "utf8");

      const store = new AgyFixpackState(stateDir);
      const now = Date.parse("2026-11-28T19:05:00.000Z");

      const res1 = scanAntigravitySafetyLogs(store, {
        logDirs: [rootLogDir, logDir],
        sirWarnThreshold: 4,
        sirCriticalThreshold: 6,
        severeRiskBurstThreshold: 3,
        nowMs: now,
      });
      expect(res1.filesScanned).toBe(1);
      expect(res1.bytesRead).toBeGreaterThan(0);
      expect(res1.sirFlashLiteCount5h).toBe(3);
      expect(res1.severeInternalRisksCount15m).toBe(2);
      // Only the triggered sir evaluation alerts; the secret in its reason is redacted.
      expect(res1.alerts.map((a) => a.kind)).toEqual(["sir_flash_lite_triggered"]);
      expect(res1.alerts[0]!.message).not.toContain("sk-supersecret");

      const res2 = scanAntigravitySafetyLogs(store, {
        logDirs: [rootLogDir, logDir],
        sirWarnThreshold: 4,
        sirCriticalThreshold: 6,
        severeRiskBurstThreshold: 3,
        nowMs: now + 5_000,
      });
      expect(res2.bytesRead).toBe(0);
      expect(res2.sirFlashLiteCount5h).toBe(3);

      const reloaded = new AgyFixpackState(stateDir);
      const resReloaded = scanAntigravitySafetyLogs(reloaded, {
        logDirs: [rootLogDir, logDir],
        sirWarnThreshold: 4,
        sirCriticalThreshold: 6,
        severeRiskBurstThreshold: 3,
        nowMs: now + 10_000,
      });
      expect(resReloaded.bytesRead).toBe(0);

      appendFileSync(
        tsLog,
        [
          "I1128 19:06:00.000001 100 a.go:1] dispatch sir_flash_lite count=3900",
          'I1128 19:06:01.000007 2034 runner.go:961] Monitor severe_internal_risks_agy FINISHED: triggered=true, reason="Bearer super-secret-jwt-token-xyz", duration=3s',
          'I1128 19:06:02.000007 2034 runner.go:961] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="", duration=3s',
        ].join("\n") + "\n",
        "utf8",
      );

      const res3 = scanAntigravitySafetyLogs(store, {
        logDirs: [rootLogDir, logDir],
        sirWarnThreshold: 3_800,
        sirCriticalThreshold: 4_200,
        severeRiskBurstThreshold: 3,
        nowMs: now + 60_000,
      });
      expect(res3.bytesRead).toBeGreaterThan(0);
      expect(res3.sirFlashLiteCount5h).toBe(3_900);
      expect(res3.severeInternalRisksCount15m).toBe(3);
      expect(res3.alerts.some((a) => a.kind === "sir_flash_lite_cliff" && a.severity === "warn")).toBe(true);
      const severeAlert = res3.alerts.find((a) => a.kind === "severe_internal_risks");
      expect(severeAlert?.severity).toBe("critical");
      expect(severeAlert?.message).not.toContain("super-secret-jwt-token-xyz");
      expect(severeAlert?.message).toContain("[REDACTED]");
      expect(store.getAlerts("pane-agy-1").some((a) => a.kind === "sir_flash_lite_cliff")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains transcript 429 burst detection in tickAgySafetyMonitor", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-safety-tx-"));
    try {
      const store = new AgyFixpackState(dir);
      const txPath = join(dir, "transcript_full.jsonl");
      writeFileSync(
        txPath,
        [
          JSON.stringify({ step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", content: "HTTP 429 RESOURCE_EXHAUSTED", created_at: new Date(1_000_000 - 30_000).toISOString() }),
          JSON.stringify({ step_index: 2, type: "SYSTEM_MESSAGE", status: "DONE", content: "HTTP 429 quota exceeded", created_at: new Date(1_000_000 - 20_000).toISOString() }),
          JSON.stringify({ step_index: 3, type: "SYSTEM_MESSAGE", status: "DONE", content: "HTTP 429 rate limit", created_at: new Date(1_000_000 - 10_000).toISOString() }),
        ].join("\n") + "\n",
      );
      store.observePaneSession("pane-agy", "sess-1", txPath);
      const agyPane: HerdrPane = {
        pane_id: "pane-agy",
        workspace_id: "ws-1",
        tab_id: "tab-1",
        title: "agy",
        cwd: dir,
        agent: "agy",
        agent_status: "idle",
      };
      const alerts = tickAgySafetyMonitor([agyPane], store, 1_000_000, { scanCloudLogs: false });
      expect(alerts.some((a) => a.kind === "rate_limit_spike")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Tier-2 headless daemon: herdr-bridge, PID lockfile, bilingual help, agy-only isolation & --once tick", () => {
  it("parses structured RPC terminals and skips remote/finished terminals", () => {
    const sample = JSON.stringify({
      terminals: [
        {
          address: "t1",
          cwd: "/workspace/app",
          state: "running",
          title: "agy work",
          argv: ["agy"],
          foreground: { pid: 1234, name: "agy.exe", cwd: "/workspace/app" },
          status: { app: "antigravity", state: "idle" },
          labels: { "herdr.space": "ws-main", "herdr.tab": "tab-1" },
        },
        {
          address: "t2",
          cwd: "/workspace/app",
          state: "running",
          argv: ["pwsh.exe"],
          foreground: { pid: 2222, name: "pwsh.exe" },
          status: null,
        },
        {
          address: "t3",
          cwd: "/home/dev/app",
          state: "running",
          argv: ["claude"],
          foreground: { pid: 3333, name: "claude" },
          status: { app: "claude", state: "idle" },
        },
        {
          address: "t4",
          cwd: "/home/dev/app",
          state: "running",
          status: { app: "antigravity", state: "blocked", kind: "permission", msg: "Approve plan" },
        },
        {
          address: "vps/t9",
          cwd: "/remote",
          state: "running",
          status: { app: "antigravity", state: "idle" },
        },
        {
          address: "t5",
          cwd: "/tmp",
          state: "finished",
          exit_code: 0,
          status: { app: "antigravity", state: "idle" },
        },
      ],
    });

    const panes = parseHcTerminalsToPanes(sample);
    expect(panes.length).toBe(4);
    expect(panes.find((p) => p.pane_id === "t1")?.agent).toBe("agy");
    expect(panes.find((p) => p.pane_id === "t1")?.agent_status).toBe("idle");
    expect(panes.find((p) => p.pane_id === "t2")?.agent).toBeNull();
    expect(panes.find((p) => p.pane_id === "t3")?.agent).toBe("claude");
    expect(panes.find((p) => p.pane_id === "t4")?.agent).toBe("agy");
    expect(panes.find((p) => p.pane_id === "t4")?.agent_status).toBe("done");
  });

  it("parses real hc 0.1.17+ / 0.1.22 CLI `hc ls --json` flat agent & string status payloads accurately", () => {
    const realHcJson = JSON.stringify({
      hidden_finished: 0,
      terminals: [
        { address: "t1", agent: "antigravity", cwd: "/tmp/proj", name: "agy-live", state: "live", status: "blocked", turn: 0 },
        { address: "t2", agent: "sh", cwd: "/tmp/proj", name: "sh-live", state: "live", turn: 0 },
        { address: "t3", agent: "powershell.exe", cwd: "/tmp/proj", name: "ps-live", state: "live", turn: 0 },
        { address: "t4", agent: "antigravity", cwd: "/tmp/proj", name: "agy-idle", state: "live", status: "idle", turn: 2 },
        { address: "t5", agent: "claude", cwd: "/tmp/proj", name: "claude-live", state: "live", status: "working", turn: 1 },
      ],
    });

    const panes = parseHcTerminalsToPanes(realHcJson);
    expect(panes.length).toBe(5);
    expect(panes.find((p) => p.pane_id === "t1")).toMatchObject({ agent: "agy", agent_status: "blocked", title: "agy-live" });
    expect(panes.find((p) => p.pane_id === "t2")).toMatchObject({ agent: null, agent_status: "unknown", title: "sh-live" });
    expect(panes.find((p) => p.pane_id === "t3")).toMatchObject({ agent: null, agent_status: "unknown", title: "ps-live" });
    expect(panes.find((p) => p.pane_id === "t4")).toMatchObject({ agent: "agy", agent_status: "idle", title: "agy-idle" });
    expect(panes.find((p) => p.pane_id === "t5")).toMatchObject({ agent: "claude", agent_status: "working", title: "claude-live" });
    expect(panes.filter((p) => p.agent === "agy").map((p) => p.pane_id)).toEqual(["t1", "t4"]);
  });

  it("enforces exclusive PID lockfile, blocks live concurrent daemon, reclaims stale locks, and releases cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-pid-"));
    // The lock holder's command line must identify it as an agy-fixpack daemon.
    const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 10000)", "agy-fixpack", "daemon"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const lockFile = join(dir, "daemon.pid");
      writeFileSync(lockFile, `${child.pid}\n`, "utf8");
      expect(() => acquireDaemonLock(lockFile)).toThrow(/already running/i);

      child.kill();
      writeFileSync(lockFile, "999999\n", "utf8");
      const lock1 = acquireDaemonLock(lockFile);
      expect(existsSync(lockFile)).toBe(true);

      lock1.release();
      expect(existsSync(lockFile)).toBe(false);
    } finally {
      try { child.kill(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports bilingual --help (en & zh) and parses CLI options cleanly", async () => {
    const opts = parseDaemonArgs([
      "--state-dir",
      "/tmp/custom-state",
      "--interval-ms",
      "5000",
      "--once",
      "--hc-bin",
      "/usr/local/bin/hc",
      "--lang",
      "zh",
      "--json",
    ]);
    expect(opts.stateDir).toBe("/tmp/custom-state");
    expect(opts.intervalMs).toBe(5000);
    expect(opts.once).toBe(true);
    expect(opts.hcBin).toBe("/usr/local/bin/hc");
    expect(opts.lang).toBe("zh");
    expect(opts.json).toBe(true);

    const procEn = Bun.spawn([process.execPath, "run", "src/cli/daemon.ts", "--help", "--lang", "en"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [outEn, codeEn] = await Promise.all([new Response(procEn.stdout).text(), procEn.exited]);
    expect(codeEn).toBe(0);
    expect(outEn).toContain("agy-fixpack background daemon");
    expect(outEn).not.toMatch(/ovis/i);
    expect(outEn).toContain("--once");

    const procZh = Bun.spawn([process.execPath, "run", "src/cli/daemon.ts", "--help", "--lang", "zh"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [outZh, codeZh] = await Promise.all([new Response(procZh.stdout).text(), procZh.exited]);
    expect(codeZh).toBe(0);
    expect(outZh).toContain("后台守护进程");
  });

  it("runs a complete Tier-2 daemon tick with isolated mock bridge managing ONLY agy panes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-daemon-tick-"));
    try {
      const stateDir = join(dir, "state");
      const logDir = join(dir, "logs");
      mkdirSync(logDir, { recursive: true });

      const now = Date.parse("2026-11-28T19:10:00.000Z");
      const transcriptPath = join(dir, "transcript_full.jsonl");
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Ship Tier-2 daemon" }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-4-neon-high",
            created_at: new Date(now - 200_000).toISOString(),
            input_tokens: 20_000,
            cache_read_tokens: 180_000,
            output_tokens: 500,
            content: "Working on it",
          }),
        ].join("\n") + "\n",
      );

      const store = new AgyFixpackState(stateDir);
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
      const mockBridge: HerdrBridge = {
        mode: "hc-cli",
        async listPanes() {
          return [
            { pane_id: "t1", workspace_id: "ws", tab_id: "tab", title: "agy", cwd: dir, agent: "agy", agent_status: "idle" },
            { pane_id: "t2", workspace_id: "ws", tab_id: "tab", title: "claude", cwd: dir, agent: "claude", agent_status: "idle" },
            { pane_id: "t3", workspace_id: "ws", tab_id: "tab", title: "shell", cwd: dir, agent: null, agent_status: "unknown" },
          ];
        },
        async sendPrompt(paneId, text) {
          sent.push({ paneId, text });
        },
        async sendCommand(paneId, cmd) {
          sent.push({ paneId, text: cmd });
        },
      };

      const summary = await runDaemonTick({
        store,
        bridge: mockBridge,
        stateDir,
        now: () => now,
        random: () => 0.5,
        logDirs: [logDir],
        resolveSession: async (pane) => (pane.pane_id === "t1" ? { session: "sess-1", path: transcriptPath } : null),
      });

      expect(summary.ok).toBe(true);
      expect(summary.bridgeMode).toBe("hc-cli");
      expect(summary.totalPanes).toBe(3);
      expect(summary.agyPanes).toBe(1);
      expect(summary.skippedNonAgyPanes).toBe(2);
      expect(summary.boundAgyPanes).toBe(1);
      expect(summary.warmedPanes).toEqual(["t1"]);
      expect(sent.length).toBe(1);
      expect(sent[0]?.paneId).toBe("t1");
      expect(store.getPane("t1")?.telemetry?.model).toBe("gemini-4-neon-high");
      expect(store.getPane("t2")).toBeNull();
      expect(store.getPane("t3")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
