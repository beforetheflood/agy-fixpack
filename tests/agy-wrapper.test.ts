import { describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { classifyAgyInvocation, runAgyWrapper } from "../src/core/agy-wrapper.ts";
import {
  AGY_FIXPACK_SHIM_MARKER,
  getAgyShimStatus,
  installAgyShim,
  resolveRealAgyBinary,
  uninstallAgyShim,
} from "../src/core/shim-manager.ts";
import { AgyFixpackState } from "../src/core/state.ts";

describe("state: 30k-450k contextCap clamping & statusline config", () => {
  it("clamps contextCap to 30k-450k and mirrors config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-state-cap-"));
    try {
      const store = new AgyFixpackState(dir);
      const tooLow = store.updateConfig({ contextCap: 20_000 });
      expect(tooLow.contextCap).toBe(30_000);
      const low = store.updateConfig({ contextCap: 40_000 });
      expect(low.contextCap).toBe(40_000);

      const high = store.updateConfig({ contextCap: 900_000 });
      expect(high.contextCap).toBe(450_000);

      const mid = store.updateConfig({
        contextCap: 250_000,
        statusline: {
          ...store.getConfig().statusline,
          preset: "full",
          stackWithDefault: true,
          showQuota: false,
        },
      });
      expect(mid.contextCap).toBe(250_000);
      expect(mid.statusline.preset).toBe("full");
      expect(mid.statusline.stackWithDefault).toBe(true);
      expect(mid.statusline.showQuota).toBe(false);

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

describe("agy-wrapper: 4 deterministic Tier-2 routing paths", () => {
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
});
