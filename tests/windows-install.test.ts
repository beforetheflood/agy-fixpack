import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildWindowsPs1ShimContent,
  buildWindowsShimContent,
  defaultWindowsRegistryRunner,
  installAgyShim,
  parseUserPathReadOutput,
  syncWindowsUserPath,
  uninstallAgyShim,
  type WindowsRegistryRunner,
} from "../src/core/shim-manager.ts";
import {
  agyHooksFilePath,
  agySettingsFilePath,
  buildNodeHookCommand,
  installAgyFixpackHooks,
  installAgyFixpackStatusLine,
  isManagedStatusLineValue,
  quoteShellArg,
  syncOutputFilterPermission,
  uninstallAgyFixpackHooks,
  windowsBareCommandPath,
  writeHookLauncher,
} from "../src/core/agy-binding.ts";
import { applyModuleSelections, installSingleFeature, shouldManageWindowsUserPath, uninstallSingleFeature } from "../src/cli/installer.ts";
import { checkShimPrecedesRealAgy, checkVolatileHookTaint, runDoctor, versionProbeCommand } from "../src/cli/doctor.ts";
import { createTuiState } from "../src/cli/setup-tui.ts";
import { FENCE_START } from "../src/cli/rules-templates.ts";
import { DEFAULT_MODULE_SELECTIONS, type ModuleSelections } from "../src/shared/types.ts";
// @ts-expect-error plain .mjs launcher without type declarations
import { buildBunLaunch, findBunBinary, resolveBatchShimTarget } from "../bin/agy-fixpack.mjs";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function b64(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

describe("Windows user PATH sync (HKCU)", () => {
  it("decodes non-ASCII entries losslessly from the PowerShell reader and treats only an explicit ABSENT as empty", () => {
    const value = "C:\\Users\\张三\\bin;%USERPROFILE%\\tools";
    expect(parseUserPathReadOutput(`AGYFX-OK ExpandString ${b64(value)}\r\n`)).toEqual({ value, type: "REG_EXPAND_SZ" });
    expect(parseUserPathReadOutput(`AGYFX-OK String ${b64("C:\\a")}`)).toEqual({ value: "C:\\a", type: "REG_SZ" });
    expect(parseUserPathReadOutput("AGYFX-OK String \n")).toEqual({ value: "", type: "REG_SZ" });
    expect(parseUserPathReadOutput("AGYFX-ABSENT\r\n")).toBeNull();
    expect(() => parseUserPathReadOutput("")).toThrow();
    expect(() => parseUserPathReadOutput("AGYFX-OK Binary AAAA")).toThrow();
    expect(() => parseUserPathReadOutput("ERROR: something")).toThrow();
  });

  it("never writes the PATH back when the current value could not be read", () => {
    const writes: string[] = [];
    const runner = defaultWindowsRegistryRunner((script, env) => {
      if (env?.["AGYFX_NEW_USER_PATH"] !== undefined) {
        writes.push(env["AGYFX_NEW_USER_PATH"]);
        return "AGYFX-WRITTEN\r\n";
      }
      if (script.includes("GetValueKind")) throw new Error("powershell timed out");
      return "";
    });
    expect(() => syncWindowsUserPath("C:\\Users\\u\\.local\\bin\\agy-fixpack-shim", "add", runner)).toThrow();
    expect(writes).toEqual([]);

    // installAgyShim swallows the error but still must not touch the registry
    const dir = tmp("agyfx-win-shim-");
    try {
      installAgyShim({ home: join(dir, "home"), shimDir: join(dir, "shim"), platform: "win32", env: {}, windowsRegistry: runner });
      expect(writes).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes through the environment (no command-line quoting), keeps the value type and trailing backslashes", () => {
    let stored = { value: "C:\\Tools\\;D:\\Users\\李四\\bin\\", kind: "ExpandString" };
    const scripts: string[] = [];
    const runner = defaultWindowsRegistryRunner((script, env) => {
      scripts.push(script);
      if (env?.["AGYFX_NEW_USER_PATH"] !== undefined) {
        stored = { value: env["AGYFX_NEW_USER_PATH"], kind: /ExpandString/.test(script) ? "ExpandString" : "String" };
        return "AGYFX-WRITTEN";
      }
      if (script.includes("GetValueKind")) return `AGYFX-OK ${stored.kind} ${b64(stored.value)}`;
      return "";
    });
    const shim = "C:\\Users\\u\\.local\\bin\\agy-fixpack-shim";
    expect(syncWindowsUserPath(shim, "add", runner).changed).toBe(true);
    expect(stored).toEqual({ value: `${shim};C:\\Tools\\;D:\\Users\\李四\\bin\\`, kind: "ExpandString" });
    // no script ever carries a double quote (PowerShell 5.1 re-parses them) or the PATH value itself
    expect(scripts.every((s) => !s.includes('"') && !s.includes("李四"))).toBe(true);
    expect(syncWindowsUserPath(shim, "remove", runner).changed).toBe(true);
    expect(stored.value).toBe("C:\\Tools\\;D:\\Users\\李四\\bin\\");
  });

  it("skips the write when nothing changes (absent entry on remove, trailing ';', already first) and dedupes quoted entries", () => {
    const shim = "C:\\Users\\u\\.local\\bin\\agy-fixpack-shim";
    const make = (value: string) => {
      const state = { value, writes: 0 };
      const runner: WindowsRegistryRunner = {
        readUserPath: () => ({ value: state.value, type: "REG_EXPAND_SZ" }),
        writeUserPath: (v) => { state.writes += 1; state.value = v; },
        broadcast: () => {},
      };
      return { state, runner };
    };
    const a = make("C:\\a;C:\\b;");
    expect(syncWindowsUserPath(shim, "remove", a.runner).changed).toBe(false);
    expect(a.state.writes).toBe(0);
    const b = make(`${shim};C:\\a;`);
    expect(syncWindowsUserPath(shim, "add", b.runner).changed).toBe(false);
    expect(b.state.writes).toBe(0);
    const c = make(`"${shim}";C:\\a`);
    expect(syncWindowsUserPath(shim, "remove", c.runner).changed).toBe(true);
    expect(c.state.value).toBe("C:\\a");
    const d = make(`C:\\a;"${shim}\\"`);
    syncWindowsUserPath(shim, "add", d.runner);
    expect(d.state.value).toBe(`${shim};C:\\a`);
  });

  it("only manages the user PATH for the real home (isolated --home runs never edit HKCU)", () => {
    expect(shouldManageWindowsUserPath("C:\\Users\\u", "C:\\Users\\u", "win32")).toBe(true);
    expect(shouldManageWindowsUserPath("c:\\users\\U\\", "C:\\Users\\u", "win32")).toBe(true);
    expect(shouldManageWindowsUserPath("/tmp/isolated-home", "/home/u", "linux")).toBe(false);
  });
});

describe("Windows agy.cmd / agy.ps1 shim content", () => {
  const env = { USERPROFILE: "C:\\Users\\张三", LOCALAPPDATA: "C:\\Users\\张三\\AppData\\Local" };

  it("uses labels instead of ( ) blocks so ERRORLEVEL is read after the command and `)` arguments are safe", () => {
    const cmd = buildWindowsShimContent("C:\\Users\\u\\.bun\\bin\\bun.exe", "C:\\src\\agy-fixpack\\bin\\agy-fixpack.ts", "C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe");
    const lines = cmd.split("\r\n");
    expect(lines.some((l) => /\($|^\s*\)/.test(l))).toBe(false);
    expect(cmd).toContain('if not "%AGY_FIXPACK_BYPASS%"=="1" goto agyfx_wrapper');
    expect(cmd).toContain('"C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe" %*');
    // ERRORLEVEL is captured once, on its own line, after every branch converged on the end label
    const endIdx = lines.indexOf(":agyfx_end");
    expect(lines[endIdx + 1]).toBe('set "AGYFX_RC=%ERRORLEVEL%"');
    expect(lines.filter((l) => l.includes("%ERRORLEVEL%")).length).toBe(1);
    expect(lines.at(-2)).toBe("exit /b %AGYFX_RC%");
    expect(/[^\x00-\x7f]/.test(cmd)).toBe(false);
  });

  it("doubles % in every path and spells profile paths through %USERPROFILE% / %LOCALAPPDATA% (no OEM code page issue)", () => {
    const cmd = buildWindowsShimContent(
      "C:\\Users\\张三\\.bun\\bin\\bun.exe",
      "C:\\Users\\张三\\100%\\agy-fixpack\\bin\\agy-fixpack.ts",
      "C:\\Users\\张三\\AppData\\Local\\agy\\bin\\agy.exe",
      env,
    );
    expect(cmd).toContain('"%USERPROFILE%\\.bun\\bin\\bun.exe" run "%USERPROFILE%\\100%%\\agy-fixpack\\bin\\agy-fixpack.ts" agy %*');
    expect(cmd).toContain('"%LOCALAPPDATA%\\agy\\bin\\agy.exe" %*');
    expect(/[^\x00-\x7f]/.test(cmd)).toBe(false);
    expect(cmd).not.toContain("chcp");
  });

  it("switches the batch parser to UTF-8 only when a non-ASCII path remains, and restores the code page", () => {
    const cmd = buildWindowsShimContent("C:\\Users\\张三\\.bun\\bin\\bun.exe", "D:\\项目\\agy-fixpack\\bin\\agy-fixpack.ts", null, env);
    const lines = cmd.split("\r\n");
    const chcpIdx = lines.indexOf("chcp 65001 >nul");
    const firstNonAscii = lines.findIndex((l) => /[^\x00-\x7f]/.test(l));
    expect(chcpIdx).toBeGreaterThan(0);
    expect(firstNonAscii).toBeGreaterThan(chcpIdx);
    expect(cmd).toContain("if defined AGYFX_PREV_CP chcp %AGYFX_PREV_CP:.=% >nul 2>&1");
    expect(lines.indexOf('set "AGYFX_RC=%ERRORLEVEL%"')).toBeLessThan(lines.findIndex((l) => l.startsWith("if defined AGYFX_PREV_CP")));
  });

  it("agy.ps1 carries a UTF-8 BOM and fails with a non-zero exit when bun is missing", () => {
    const ps1 = buildWindowsPs1ShimContent("C:\\Users\\张三\\.bun\\bin\\bun.exe", "C:\\Users\\张三\\agy-fixpack\\bin\\agy-fixpack.ts");
    expect(ps1.charCodeAt(0)).toBe(0xfeff);
    expect(ps1).toContain("exit 127");
    expect(ps1).not.toContain("& bun run");

    const dir = tmp("agyfx-ps1-");
    try {
      installAgyShim({ home: join(dir, "home"), shimDir: join(dir, "shim"), platform: "win32", env: {}, manageWindowsPath: false });
      const raw = readFileSync(join(dir, "shim", "agy.ps1"));
      expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(uninstallAgyShim({ home: join(dir, "home"), shimDir: join(dir, "shim"), platform: "win32", env: {}, manageWindowsPath: false }).removed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Windows hook command lines (agy runs them via cmd.exe /c, double quotes do not survive)", () => {
  it("uses an 8.3 directory for spaced paths, created first, keeping a recognisable file name", () => {
    const dir = tmp("agyfx-hookcmd-");
    try {
      const spaced = join(dir, "John Smith", "state");
      const seen: string[] = [];
      const shortPath = (p: string) => {
        seen.push(p);
        if (!existsSync(p)) return null; // real 8.3 lookups need an existing entry
        return p.startsWith(join(dir, "John Smith")) ? p.replace("John Smith", "JOHNSM~1") : null;
      };
      const home = join(dir, "home");
      mkdirSync(home, { recursive: true });
      installAgyFixpackHooks({ home, stateDir: spaced, platform: "win32", windowsShortPath: shortPath, moduleD: "smart-pretooluse-gate" });
      const hooks = JSON.parse(readFileSync(agyHooksFilePath(home), "utf8"));
      const commands = JSON.stringify(hooks);
      expect(commands).not.toContain('\\"');
      // JSON-escaped backslashes; on Linux `join` uses "/" up to the short dir and the code appends "\\state"
      const shortDir = JSON.stringify(join(dir, "JOHNSM~1")).slice(1, -1);
      expect(commands).toMatch(new RegExp(`--state-dir ${shortDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\\\\\\\|/)state`));
      expect(commands).not.toContain("John Smith");
      expect(seen).toContain(spaced.replace(/[\\/]state$/, ""));
      expect(existsSync(spaced)).toBe(true);

      const slHome = join(dir, "home2");
      const sl = installAgyFixpackStatusLine({ home: slHome, stateDir: spaced, platform: "win32", windowsShortPath: shortPath });
      expect(sl.status.installed).toBe(true);
      expect(sl.status.command).not.toContain('"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the long file name when only the directory needs an 8.3 form", () => {
    const short = (p: string) => (p === "C:\\Program Files\\agy-fixpack\\src\\hooks" ? "C:\\PROGRA~1\\AGY-FI~1\\src\\hooks" : null);
    expect(windowsBareCommandPath("C:\\Program Files\\agy-fixpack\\src\\hooks\\agy-statusline.mjs", { windowsShortPath: short })).toBe(
      "C:\\PROGRA~1\\AGY-FI~1\\src\\hooks\\agy-statusline.mjs",
    );
    expect(windowsBareCommandPath("C:\\a&b\\x.mjs", { windowsShortPath: () => null })).toBeNull();
    expect(windowsBareCommandPath("C:\\plain\\x.mjs", { windowsShortPath: () => null })).toBe("C:\\plain\\x.mjs");
  });

  it("falls back to a launcher in the state dir when no 8.3 name exists, and the launcher runs the hook with the intended argv", () => {
    const dir = tmp("agyfx-launcher-");
    try {
      const repo = join(dir, "My Repo", "src", "hooks");
      mkdirSync(repo, { recursive: true });
      const script = join(repo, "agy-statusline.mjs");
      writeFileSync(
        script,
        [
          'import { pathToFileURL } from "node:url";',
          'import { resolve } from "node:path";',
          "const isMain = import.meta.url === pathToFileURL(resolve(process.argv[1])).href;",
          "console.log(JSON.stringify({ isMain, args: process.argv.slice(2) }));",
        ].join("\n"),
      );
      const stateDir = join(dir, "state");
      mkdirSync(stateDir, { recursive: true });
      // no 8.3 names at all; the state dir itself needs no quoting
      const cmd = buildNodeHookCommand("statusline", script, ["--state-dir", { path: join(dir, "Data & Co") }], stateDir, {
        platform: "win32",
        windowsShortPath: () => null,
      });
      expect(cmd).not.toContain('"');
      const launcher = cmd.replace(/^node /, "");
      expect(launcher.endsWith("agy-statusline.mjs")).toBe(true);
      expect(isManagedStatusLineValue({ command: cmd })).toBe(true);
      const res = spawnSync("node", [launcher, "--extra"], { encoding: "utf8" });
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout.trim())).toEqual({ isMain: true, args: ["--state-dir", join(dir, "Data & Co"), "--extra"] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writeHookLauncher embeds non-ASCII paths as a JS string literal", () => {
    const dir = tmp("agyfx-launcher2-");
    try {
      const f = join(dir, "l", "x.mjs");
      writeHookLauncher(f, "D:\\项目\\it's\\a.mjs", ["--state-dir", "C:\\Users\\张三\\s"]);
      const text = readFileSync(f, "utf8");
      expect(text).toContain(JSON.stringify("D:\\项目\\it's\\a.mjs"));
      expect(spawnSync("node", ["--check", f]).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the last-resort quoted form no longer doubles % (that is a .bat-only escape)", () => {
    expect(quoteShellArg("C:\\100% sure\\dir\\", { platform: "win32", windowsShortPath: () => null })).toBe('"C:\\100% sure\\dir"');
    expect(quoteShellArg("C:\\Users\\张三\\x.mjs", { platform: "win32", windowsShortPath: () => null })).toBe("C:\\Users\\张三\\x.mjs");
  });
});

describe("node launcher (bin/agy-fixpack.mjs) and doctor .cmd spawning", () => {
  it("prefers a real bun.exe anywhere on PATH over a bun.cmd batch shim", () => {
    const files = new Set(["C:\\npm\\bun.cmd", "C:\\tools\\bun.exe"]);
    const exists = (p: string) => files.has(p);
    expect(findBunBinary({ Path: '"C:\\npm";C:\\tools', USERPROFILE: "C:\\Users\\u" }, "win32", exists)).toBe("C:\\tools\\bun.exe");
    files.delete("C:\\tools\\bun.exe");
    expect(findBunBinary({ Path: "C:\\npm;C:\\tools", USERPROFILE: "C:\\Users\\u" }, "win32", exists)).toBe("C:\\npm\\bun.cmd");
  });

  it("runs the bun.exe behind an npm cmd-shim directly, else routes the .cmd through cmd.exe with escaped arguments", () => {
    const shim = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\bun\\bin\\bun.exe"   %*\r\n';
    const target = "C:\\npm\\node_modules\\bun\\bin\\bun.exe";
    expect(resolveBatchShimTarget("C:\\npm/bun.cmd", () => shim, (p: string) => p === target)).toBe(target);
    const direct = buildBunLaunch("C:\\npm/bun.cmd", ["run", "x.ts"], "win32", {}, { readFile: () => shim, exists: (p: string) => p === target });
    expect(direct).toEqual({ file: target, args: ["run", "x.ts"], options: {} });

    const viaCmd = buildBunLaunch("C:\\npm\\bun.cmd", ["run", "a b", "x&y", '"q"'], "win32", { ComSpec: "C:\\Windows\\system32\\cmd.exe" }, { readFile: () => "@echo off\r\nbun.exe %*\r\n", exists: () => false });
    expect(viaCmd.file).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(viaCmd.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(viaCmd.options).toEqual({ windowsVerbatimArguments: true });
    expect(viaCmd.args[3]).toContain("^^^&");
    expect(viaCmd.args[3]).not.toMatch(/[^^]&/);

    expect(buildBunLaunch("/usr/bin/bun", ["run"], "linux")).toEqual({ file: "/usr/bin/bun", args: ["run"], options: {} });
  });

  it("doctor probes .cmd/.bat versions through cmd.exe instead of execFile (EINVAL on current Node)", () => {
    expect(versionProbeCommand("C:\\shim\\agy.cmd", "win32", {})).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\shim\\agy.cmd" --version"'],
      windowsVerbatimArguments: true,
    });
    expect(versionProbeCommand("C:\\bin\\agy.exe", "win32", {}).file).toBe("C:\\bin\\agy.exe");
  });
});

describe("doctor / setup / installer details", () => {
  it("doctor strips quotes from Windows PATH entries when checking shim precedence", () => {
    const env = { Path: '"C:\\Users\\u\\.local\\bin\\agy-fixpack-shim";C:\\Users\\u\\AppData\\Local\\agy\\bin' };
    expect(checkShimPrecedesRealAgy("C:\\Users\\u\\.local\\bin\\agy-fixpack-shim", "C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe", env, "win32")).toBe(true);
    const env2 = { Path: '"C:\\Users\\u\\AppData\\Local\\agy\\bin\\";C:\\Users\\u\\.local\\bin\\agy-fixpack-shim' };
    expect(checkShimPrecedesRealAgy("C:\\Users\\u\\.local\\bin\\agy-fixpack-shim", "C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe", env2, "win32")).toBe(false);
  });

  it("doctor --home derives its state dir from that home and reads a BOM-prefixed hooks.json", () => {
    const dir = tmp("agyfx-doctor-");
    try {
      const home = join(dir, "home");
      mkdirSync(join(home, ".gemini", "config"), { recursive: true });
      writeFileSync(agyHooksFilePath(home), "\uFEFF{}\n");
      expect(checkVolatileHookTaint(home, dir).parseError).toBeNull();
      const report = runDoctor({ home, projectDir: dir, env: { PATH: "" } });
      expect(report.stateDir).toBe(join(home, ".local", "state", "agy-fixpack"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("interactive setup with --home uses that home's state dir", () => {
    const dir = tmp("agyfx-tui-");
    try {
      const state = createTuiState("en", { home: join(dir, "home"), projectDir: dir });
      expect(state.ctx.stateDir).toBe(join(dir, "home", ".local", "state", "agy-fixpack"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("output-filter alone: uninstall restores settings.json byte-exactly (CRLF + BOM) and consumes the backup", () => {
    const dir = tmp("agyfx-of-");
    try {
      const home = join(dir, "home");
      const stateDir = join(dir, "state");
      const settingsFile = agySettingsFilePath(home);
      mkdirSync(dirname(settingsFile), { recursive: true });
      const original = '\uFEFF{\r\n  "verbosity": "low"\r\n}\r\n';
      writeFileSync(settingsFile, original);
      syncOutputFilterPermission({ home, stateDir, enabled: true });
      const backup = join(stateDir, "agy-fixpack", "backups", "settings.orig.raw");
      expect(existsSync(backup)).toBe(true);
      syncOutputFilterPermission({ home, stateDir, enabled: false });
      expect(readFileSync(settingsFile, "utf8")).toBe(original);
      expect(existsSync(backup)).toBe(false);

      // via the feature API as well
      const opts = { home, stateDir, projectDir: dir, shimDir: join(dir, "shim") };
      expect(installSingleFeature("output-filter", opts).ok).toBe(true);
      expect(uninstallSingleFeature("output-filter", opts).ok).toBe(true);
      expect(existsSync(backup)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hooks.json with a BOM keeps byte-exact restore on uninstall", () => {
    const dir = tmp("agyfx-bom-");
    try {
      const home = join(dir, "home");
      const stateDir = join(dir, "state");
      mkdirSync(dirname(agyHooksFilePath(home)), { recursive: true });
      const original = '\uFEFF{\r\n  "mine": {"enabled": true}\r\n}\r\n';
      writeFileSync(agyHooksFilePath(home), original);
      installAgyFixpackHooks({ home, stateDir });
      uninstallAgyFixpackHooks(home, stateDir);
      expect(readFileSync(agyHooksFilePath(home), "utf8")).toBe(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("installer refuses up front (hooks.json untouched) on a bad settings.permissions shape or an unclosed AGENTS.md fence", () => {
    const dir = tmp("agyfx-pre-");
    try {
      const home = join(dir, "home");
      const stateDir = join(dir, "state");
      const projectDir = join(dir, "proj");
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(dirname(agySettingsFilePath(home)), { recursive: true });
      writeFileSync(agySettingsFilePath(home), JSON.stringify({ permissions: { allow: "everything" } }));
      const sel: ModuleSelections = { ...structuredClone(DEFAULT_MODULE_SELECTIONS), moduleB: "builtin-output-cap" };
      const r1 = applyModuleSelections({ selections: sel, home, stateDir, projectDir });
      expect(r1.ok).toBe(false);
      expect(r1.errors.join(" ")).toContain("permissions.allow");
      expect(existsSync(agyHooksFilePath(home))).toBe(false);

      writeFileSync(agySettingsFilePath(home), "{}");
      writeFileSync(join(projectDir, "AGENTS.md"), `# mine\n\n${FENCE_START}\nhalf written\n`);
      const sel2: ModuleSelections = structuredClone(DEFAULT_MODULE_SELECTIONS);
      sel2.moduleC = { ...sel2.moduleC, target: "fenced-agents-md", fastIo: true };
      const r2 = applyModuleSelections({ selections: sel2, home, stateDir, projectDir });
      expect(r2.ok).toBe(false);
      expect(r2.errors.join(" ")).toContain("AGENTS.md");
      expect(existsSync(agyHooksFilePath(home))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
