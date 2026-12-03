import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// @ts-expect-error zero-dep ESM hook script
import { isSubagentPayload, writePaneBinding } from "../src/hooks/agy-session-start.mjs";
// @ts-expect-error zero-dep ESM hook script
import { isSubagentPayload as stopGuardIsSubagent } from "../src/hooks/agy-stop-guard.mjs";
import { installAgyFixpackHooks } from "../src/core/agy-binding.ts";
import { buildKeepalivePingText } from "../src/core/keepalive.ts";
import { parseHcTerminalsToPanes } from "../src/core/herdr-bridge.ts";
import { herdrHostEnv, runAgyWrapper } from "../src/core/agy-wrapper.ts";

const HOOK = resolve(import.meta.dir, "..", "src", "hooks", "agy-session-start.mjs");

function runHook(bindDir: string, payload: unknown, env: Record<string, string>) {
  const res = spawnSync("node", [HOOK, "--binding-dir", bindDir], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, ...env },
  });
  expect(res.status).toBe(0);
}

function payload(conv: string, ws: string, lastUserInput: string | undefined, event = "SessionStart") {
  const p: Record<string, unknown> = {
    conversationId: conv,
    cwd: ws,
    hookEventName: event,
    transcriptPath: join(ws, "brain", conv, "transcript_full.jsonl"),
  };
  if (lastUserInput !== undefined) p["lastUserInput"] = lastUserInput;
  return p;
}

// Payload shapes measured on agy 1.5.20: a subagent fires SessionStart/PreInvocation from the parent's process (same
// pane env) with `lastUserInput: ""`; a resumed conversation (`agy --conversation`, `-c`) fires no SessionStart at all.
describe("pane binding: subagents and resumed sessions", () => {
  it("a subagent's SessionStart never replaces the main conversation's binding", () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-bind-"));
    try {
      const bind = join(dir, "bindings");
      const env = { HC_TERMINAL_ID: "t1r" };
      runHook(bind, payload("main-1", dir, "fix the build"), env);
      runHook(bind, payload("sub-1", dir, ""), env);
      runHook(bind, payload("sub-1", dir, "", "PreInvocation"), env);
      const rec = JSON.parse(readFileSync(join(bind, "pane-t1r.json"), "utf8"));
      expect(rec.sessionId).toBe("main-1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("PreInvocation binds a resumed conversation that never fired SessionStart", () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-bind-"));
    try {
      const bind = join(dir, "bindings");
      runHook(bind, payload("resumed-9", dir, "continue", "PreInvocation"), { HC_TERMINAL_ID: "t24" });
      expect(JSON.parse(readFileSync(join(bind, "pane-t24.json"), "utf8")).sessionId).toBe("resumed-9");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("payloads without lastUserInput (older agy) still count as the main conversation", () => {
    expect(isSubagentPayload({ conversationId: "x" })).toBe(false);
    expect(isSubagentPayload({ conversationId: "x", lastUserInput: "hi" })).toBe(false);
    expect(isSubagentPayload({ conversationId: "x", lastUserInput: "" })).toBe(true);
    expect(stopGuardIsSubagent({ conversationId: "x", lastUserInput: "" }, "/nonexistent")).toBe(true);
    expect(stopGuardIsSubagent({ conversationId: "x", lastUserInput: "go" }, "/nonexistent")).toBe(false);
  });

  it("an unchanged binding is not rewritten on every model call, a changed one is", () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-bind-"));
    try {
      const rec = { sessionId: "a", transcriptPath: "/t/a", paneId: "t5", cwd: "/w", updatedAt: 1_000 };
      expect(writePaneBinding(rec, dir, 1_000)).toBe(true);
      expect(writePaneBinding({ ...rec, updatedAt: 2_000 }, dir, 2_000)).toBe(false);
      expect(writePaneBinding({ ...rec, updatedAt: 11 * 60_000 }, dir, 11 * 60_000)).toBe(true);
      expect(writePaneBinding({ ...rec, sessionId: "b", updatedAt: 11 * 60_000 + 1 }, dir, 11 * 60_000 + 1)).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, "pane-t5.json"), "utf8")).sessionId).toBe("b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("setup registers the binding hook for SessionStart and PreInvocation", () => {
    const home = mkdtempSync(join(tmpdir(), "agyfx-bind-home-"));
    try {
      installAgyFixpackHooks({ home, stateDir: join(home, "state"), sessionStart: true });
      const hooksFile = join(home, ".gemini", "config", "hooks.json");
      const cfg = JSON.parse(readFileSync(hooksFile, "utf8"));
      const entry = cfg["agy-fixpack-session-start"];
      expect(entry.SessionStart[0].command).toContain("agy-session-start");
      expect(entry.PreInvocation[0].command).toBe(entry.SessionStart[0].command);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("keepalive and summary wording", () => {
  it("the heartbeat is one short line", () => {
    const text = buildKeepalivePingText("abc-1");
    expect(text).toBe("[AGY_FIXPACK_KEEPALIVE:abc-1] Reply exactly: OK");
  });

});

describe("herdr host environment", () => {
  it("drops the bypass marker and terminal-local settings", () => {
    const env = herdrHostEnv({ PATH: "/bin", NO_COLOR: "1", FORCE_COLOR: "3", CLICOLOR: "0", CLICOLOR_FORCE: "1", TERM: "dumb", AGY_FIXPACK_BYPASS: "1", LANG: "C" });
    expect(env).toEqual({ PATH: "/bin", LANG: "C" });
    expect(herdrHostEnv({ TERM: "xterm-256color" })).toEqual({ TERM: "xterm-256color" });
  });

  it("hc server start / run never see NO_COLOR from the launching terminal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-hostenv2-"));
    try {
      const seen: Array<string | undefined> = [];
      await runAgyWrapper([], {
        env: { PATH: "/usr/bin", NO_COLOR: "1" },
        cwd: dir,
        stateDir: join(dir, "state"),
        isTTY: true,
        resolveRealAgy: () => "/usr/bin/agy",
        resolveHc: () => "/usr/local/bin/hc",
        ensureDaemon: () => true,
        spawnCapture: async (cmd, opts) => {
          seen.push(opts.env["NO_COLOR"]);
          if (cmd[1] === "run") return { exitCode: 0, stdout: JSON.stringify({ address: "t1" }), stderr: "" };
          if (cmd[1] === "get") return { exitCode: 0, stdout: JSON.stringify({ state: "finished", exit_code: 0 }), stderr: "" };
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        spawnInherit: async () => ({ exitCode: 0 }),
      });
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.filter((v) => v !== undefined)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("herdr pane detection", () => {
  it("a kept terminal whose agy was replaced by a shell is not an agy pane", () => {
    const panes = parseHcTerminalsToPanes(
      JSON.stringify([
        { address: "t9", agent: "bash", argv: ["agy"], labels: { "herdr.agent": "agy" }, state: "live", status: "idle" },
        { address: "t5", agent: "antigravity", argv: null, state: "live", status: "done" },
        { address: "t6", argv: ["agy"], state: "live", status: "idle" },
      ]),
    );
    expect(panes.find((p) => p.pane_id === "t9")?.agent).toBeNull();
    expect(panes.find((p) => p.pane_id === "t5")?.agent).toBe("agy");
    // hc builds that report no `agent` field still fall back to argv.
    expect(panes.find((p) => p.pane_id === "t6")?.agent).toBe("agy");
  });
});
