import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonEnv, defaultEnsureBackgroundDaemon, runAgyWrapper, windowsDaemonCommandLine } from "../src/core/agy-wrapper.ts";

// AGY_FIXPACK_BYPASS=1 is only for the real agy the wrapper starts itself. A long-lived herdr server or daemon that
// inherits it hands it to every pane it hosts later, and every later `agy` there silently skips the wrapper.
describe("wrapper: the bypass marker never reaches herdr or the daemon", () => {
  it("plain terminal: hc server start / hc run / attach / get and the daemon run without AGY_FIXPACK_BYPASS", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-hostenv-"));
    try {
      const hcEnvs: Array<[string, string | undefined]> = [];
      const agyEnvs: Array<string | undefined> = [];
      let daemonBypass: string | undefined = "unset";
      const code = await runAgyWrapper([], {
        env: { PATH: "/usr/bin" },
        cwd: dir,
        stateDir: join(dir, "state"),
        isTTY: true,
        resolveRealAgy: () => "/usr/bin/agy",
        resolveHc: () => "/usr/local/bin/hc",
        ensureDaemon: (_sd, dEnv) => { daemonBypass = dEnv["AGY_FIXPACK_BYPASS"]; return true; },
        spawnCapture: async (cmd, opts) => {
          hcEnvs.push([cmd.slice(1, 3).join(" "), opts.env["AGY_FIXPACK_BYPASS"]]);
          if (cmd[1] === "run") return { exitCode: 0, stdout: JSON.stringify({ address: "t1" }), stderr: "" };
          if (cmd[1] === "get") return { exitCode: 0, stdout: JSON.stringify({ state: "finished", exit_code: 0 }), stderr: "" };
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        spawnInherit: async (cmd, opts) => {
          if (cmd[0] === "/usr/bin/agy") agyEnvs.push(opts.env["AGY_FIXPACK_BYPASS"]);
          else hcEnvs.push([cmd.slice(1, 2).join(" "), opts.env["AGY_FIXPACK_BYPASS"]]);
          return { exitCode: 0 };
        },
      });
      expect(code).toBe(0);
      expect(hcEnvs.map((e) => e[0])).toContain("server start");
      expect(hcEnvs.filter(([, v]) => v !== undefined)).toEqual([]);
      expect(daemonBypass).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inside herdr: the daemon starts without the marker, the real agy still gets it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agyfx-hostenv-"));
    try {
      let daemonBypass: string | undefined = "unset";
      const agyBypass: Array<string | undefined> = [];
      await runAgyWrapper([], {
        env: { HC_TERMINAL_ID: "t7" },
        cwd: dir,
        stateDir: join(dir, "state"),
        isTTY: true,
        resolveRealAgy: () => "/usr/bin/agy",
        ensureDaemon: (_sd, dEnv) => { daemonBypass = dEnv["AGY_FIXPACK_BYPASS"]; return true; },
        spawnInherit: async (_cmd, opts) => { agyBypass.push(opts.env["AGY_FIXPACK_BYPASS"]); return { exitCode: 0 }; },
      });
      expect(daemonBypass).toBeUndefined();
      expect(agyBypass).toEqual(["1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("daemonEnv strips a bypass marker inherited from the caller", () => {
    expect(daemonEnv({ AGY_FIXPACK_BYPASS: "1", PATH: "/usr/bin" })).toEqual({ PATH: "/usr/bin" });
  });
});

describe("Windows: the daemon is started outside the pane's Job Object", () => {
  it("uses the WMI launcher with output appended to daemon.log", () => {
    const root = mkdtempSync(join(tmpdir(), "agyfx-wmi-"));
    try {
      const repo = join(root, "repo");
      mkdirSync(join(repo, "bin"), { recursive: true });
      writeFileSync(join(repo, "bin", "agy-fixpack.ts"), "", "utf8");
      const pluginDir = join(root, "state", "agy-fixpack");
      const calls: Array<[string, string]> = [];
      const ok = defaultEnsureBackgroundDaemon(join(root, "state"), pluginDir, repo, {}, () => "dead", {
        platform: "win32",
        startOutsideJob: (cl, cwd) => { calls.push([cl, cwd]); return 4242; },
      });
      expect(ok).toBe(true);
      expect(calls.length).toBe(1);
      expect(calls[0]![0]).toContain(' "daemon" "--state-dir" ');
      expect(calls[0]![0]).toContain("daemon.log");
      expect(calls[0]![1]).toBe(repo);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("builds a cmd.exe line that survives spaces and % in paths", () => {
    const cl = windowsDaemonCommandLine("C:\\Program Files\\bun\\bun.exe", "D:\\My Repo\\bin\\agy-fixpack.ts", "C:\\Users\\u\\100% state", "C:\\Users\\u\\s\\daemon.log");
    expect(cl.startsWith('cmd.exe /d /s /c ""C:\\Program Files\\bun\\bun.exe" "run"')).toBe(true);
    expect(cl).toContain('"daemon" "--state-dir" "C:\\Users\\u\\100%%cd:~,% state"');
    expect(cl.endsWith(' >>"C:\\Users\\u\\s\\daemon.log" 2>&1"')).toBe(true);
  });
});
