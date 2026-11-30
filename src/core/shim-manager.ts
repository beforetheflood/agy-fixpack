import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

export const AGY_FIXPACK_SHIM_MARKER = "AGY_FIXPACK_SHIM_MARKER";

export interface AgyShimStatus {
  installed: boolean;
  shimDir: string;
  shimPath: string;
  onPath: boolean;
  realAgyPath: string | null;
}

export interface ShimOptions {
  /** Windows only: prepend/remove the shim dir in HKCU user PATH (default true). */
  manageWindowsPath?: boolean;
  windowsRegistry?: WindowsRegistryRunner;
  home?: string;
  shimDir?: string;
  repoRoot?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}

export function defaultShimDir(home: string = homedir()): string {
  return join(home, ".local", "bin", "agy-fixpack-shim");
}

function shimFileName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "agy.cmd" : "agy";
}

function normalizePathForCompare(rawPath: string, platform: NodeJS.Platform): string {
  let canonical = resolve(rawPath);
  try {
    if (existsSync(canonical)) canonical = realpathSync(canonical);
  } catch {
    // keep resolved path
  }
  const stripped = canonical.replace(/[\\/]+$/, "");
  return platform === "win32" ? stripped.toLowerCase() : stripped;
}

function splitPathEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform): string[] {
  const pathKey =
    platform === "win32"
      ? Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH"
      : "PATH";
  const raw = env[pathKey] ?? env["PATH"] ?? "";
  if (!raw) return [];
  const sep = platform === "win32" ? ";" : delimiter;
  return raw
    .split(sep)
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
}

export function isDirOnPath(
  dir: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const target = normalizePathForCompare(dir, platform);
  for (const entry of splitPathEnv(env, platform)) {
    if (normalizePathForCompare(entry, platform) === target) return true;
  }
  return false;
}

function isOurShimFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > 16 * 1024) return false;
    const head = readFileSync(filePath, "utf8");
    return head.includes(AGY_FIXPACK_SHIM_MARKER);
  } catch {
    return false;
  }
}

function isExecutableCandidate(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32" && (st.mode & 0o111) === 0) return false;
    return !isOurShimFile(filePath);
  } catch {
    return false;
  }
}

/**
 * Resolves the real native `agy` executable while strictly skipping our own shim directory
 * and any file carrying `AGY_FIXPACK_SHIM_MARKER`, guaranteeing zero infinite recursion.
 */
export function resolveRealAgyBinary(options: {
  shimDir?: string;
  home?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
} = {}): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? env["HOME"] ?? env["USERPROFILE"] ?? homedir();
  const shimDirNorm = normalizePathForCompare(options.shimDir ?? defaultShimDir(home), platform);

  const explicit = env["AGY_FIXPACK_REAL_AGY"]?.trim();
  if (explicit && existsSync(explicit)) {
    const explicitDir = normalizePathForCompare(dirname(explicit), platform);
    if (explicitDir !== shimDirNorm && isExecutableCandidate(explicit, platform)) {
      return explicit;
    }
  }

  const candidateNames =
    platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"];

  for (const dir of splitPathEnv(env, platform)) {
    if (normalizePathForCompare(dir, platform) === shimDirNorm) continue;
    for (const name of candidateNames) {
      const full = join(dir, name);
      if (isExecutableCandidate(full, platform)) return full;
    }
  }

  const fallbackLocations =
    platform === "win32"
      ? [
          join(env["LOCALAPPDATA"] || join(home, "AppData", "Local"), "agy", "bin", "agy.exe"),
          join(env["LOCALAPPDATA"] || join(home, "AppData", "Local"), "Programs", "antigravity", "agy.exe"),
          join(home, ".antigravity", "bin", "agy.exe"),
          join(home, ".local", "bin", "agy.exe"),
        ]
      : [
          join(home, ".antigravity", "bin", "agy"),
          join(home, ".local", "bin", "agy"),
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
        ];

  for (const candidate of fallbackLocations) {
    if (normalizePathForCompare(dirname(candidate), platform) === shimDirNorm) continue;
    if (isExecutableCandidate(candidate, platform)) return candidate;
  }

  return null;
}

function resolveBunBin(env: Record<string, string | undefined>, platform: NodeJS.Platform): string {
  const execBase = resolve(process.execPath).toLowerCase();
  if (execBase.endsWith("bun") || execBase.endsWith("bun.exe")) {
    return process.execPath;
  }
  const found = Bun.which("bun", { PATH: env["PATH"] ?? "" });
  if (found) return found;
  const home = env["HOME"] ?? env["USERPROFILE"] ?? homedir();
  const homeBun = join(home, ".bun", "bin", platform === "win32" ? "bun.exe" : "bun");
  if (existsSync(homeBun)) return homeBun;
  return "bun";
}

function defaultRepoRoot(): string {
  return resolve(dirname(import.meta.path), "..", "..");
}

function quotePosixSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function quotePowerShellSingle(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function buildWindowsShimContent(bunBin: string, entryScript: string, realAgy: string | null = null): string {
  const safeBun = bunBin.replace(/[\r\n"]/g, "");
  const safeEntry = entryScript.replace(/[\r\n"]/g, "");
  const safeReal = realAgy ? realAgy.replace(/[\r\n"%]/g, "") : "";
  return [
    "@echo off",
    `REM ${AGY_FIXPACK_SHIM_MARKER} — managed by agy-fixpack (Tier 2)`,
    "setlocal",
    // AGY_FIXPACK_BYPASS=1 runs the real agy directly, with no wrapper process in between.
    ...(safeReal ? [`if "%AGY_FIXPACK_BYPASS%"=="1" if exist "${safeReal}" (`, `  "${safeReal}" %*`, "  exit /b %ERRORLEVEL%", ")"] : []),
    `if exist "${safeBun}" (`,
    `  "${safeBun}" run "${safeEntry}" agy %*`,
    ") else (",
    `  bun run "${safeEntry}" agy %*`,
    ")",
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

function buildWindowsPs1ShimContent(bunBin: string, entryScript: string, realAgy: string | null = null): string {
  const safeBun = quotePowerShellSingle(bunBin.replace(/[\r\n]/g, ""));
  const safeEntry = quotePowerShellSingle(entryScript.replace(/[\r\n]/g, ""));
  return [
    `# ${AGY_FIXPACK_SHIM_MARKER} — managed by agy-fixpack (Tier 2)`,
    ...(realAgy
      ? [
          `$real = ${quotePowerShellSingle(realAgy.replace(/[\r\n]/g, ""))}`,
          "if ($env:AGY_FIXPACK_BYPASS -eq '1' -and (Test-Path -LiteralPath $real)) { & $real @args; exit $LASTEXITCODE }",
        ]
      : []),
    `$bun = ${safeBun}`,
    `$entry = ${safeEntry}`,
    "if (Test-Path -LiteralPath $bun) {",
    "  & $bun run $entry agy @args",
    "} else {",
    "  & bun run $entry agy @args",
    "}",
    "exit $LASTEXITCODE",
    "",
  ].join("\r\n");
}

function writeFileAtomicShim(targetPath: string, content: string, mode: number, chmodExec: boolean): void {
  const tmp = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode });
    if (chmodExec) {
      chmodSync(tmp, 0o755);
    }
    renameSync(tmp, targetPath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function buildPosixShimContent(bunBin: string, entryScript: string, realAgy: string | null = null): string {
  const safeBun = quotePosixSingle(bunBin.replace(/[\r\n]/g, ""));
  const safeEntry = quotePosixSingle(entryScript.replace(/[\r\n]/g, ""));
  const safeReal = realAgy ? quotePosixSingle(realAgy.replace(/[\r\n]/g, "")) : null;
  return [
    "#!/bin/sh",
    `# ${AGY_FIXPACK_SHIM_MARKER} — managed by agy-fixpack (Tier 2)`,
    // AGY_FIXPACK_BYPASS=1 runs the real agy directly, with no wrapper process in between.
    ...(safeReal ? [`if [ "\${AGY_FIXPACK_BYPASS:-}" = "1" ] && [ -x ${safeReal} ]; then`, `  exec ${safeReal} "$@"`, "fi"] : []),
    `if [ -x ${safeBun} ]; then`,
    `  exec ${safeBun} run ${safeEntry} agy "$@"`,
    "fi",
    `exec bun run ${safeEntry} agy "$@"`,
    "",
  ].join("\n");
}

export function getAgyShimStatus(opts: ShimOptions = {}): AgyShimStatus {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? env["HOME"] ?? env["USERPROFILE"] ?? homedir();
  const shimDir = opts.shimDir ?? defaultShimDir(home);
  const shimPath = join(shimDir, shimFileName(platform));
  const ps1Path = join(shimDir, "agy.ps1");
  const installed =
    (existsSync(shimPath) && isOurShimFile(shimPath)) ||
    (platform === "win32" && existsSync(ps1Path) && isOurShimFile(ps1Path));
  const onPath = isDirOnPath(shimDir, env, platform);
  const realAgyPath = resolveRealAgyBinary({ shimDir, home, env, platform });

  return {
    installed,
    shimDir,
    shimPath,
    onPath,
    realAgyPath,
  };
}

// ---------------------------------------------------------------------------------------------
// Windows user PATH management (#3). The shim only works when it precedes the real agy on PATH, and a printed
// hint is not enough in practice. We edit HKCU\Environment\Path with reg.exe (preserving REG_EXPAND_SZ so
// %USERPROFILE%-style entries keep expanding), then broadcast WM_SETTINGCHANGE so new terminals see it.
// ---------------------------------------------------------------------------------------------

export interface WindowsRegistryRunner {
  readUserPath(): { value: string; type: "REG_SZ" | "REG_EXPAND_SZ" } | null;
  writeUserPath(value: string, type: "REG_SZ" | "REG_EXPAND_SZ"): void;
  broadcast(): void;
}

function normWinPathEntry(p: string): string {
  return p.trim().replace(/[\\/]+$/, "").toLowerCase();
}

/** Pure helper: returns the new user PATH with `shimDir` first (add) or removed (remove). */
export function computeWindowsUserPath(prev: string, shimDir: string, mode: "add" | "remove"): string {
  const target = normWinPathEntry(shimDir);
  const entries = prev.split(";").filter((e) => e.trim().length > 0 && normWinPathEntry(e) !== target);
  return (mode === "add" ? [shimDir, ...entries] : entries).join(";");
}

export function defaultWindowsRegistryRunner(): WindowsRegistryRunner {
  return {
    readUserPath() {
      try {
        const out = execFileSync("reg", ["query", "HKCU\\Environment", "/v", "Path"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
        const m = /^\s*Path\s+(REG_EXPAND_SZ|REG_SZ)\s+(.*)$/im.exec(out);
        return m ? { value: m[2]!.trim(), type: m[1] as "REG_SZ" | "REG_EXPAND_SZ" } : { value: "", type: "REG_EXPAND_SZ" };
      } catch {
        return { value: "", type: "REG_EXPAND_SZ" };
      }
    },
    writeUserPath(value, type) {
      execFileSync("reg", ["add", "HKCU\\Environment", "/v", "Path", "/t", type, "/d", value, "/f"], { windowsHide: true, stdio: "ignore" });
    },
    broadcast() {
      try {
        // Setting any user variable through .NET broadcasts WM_SETTINGCHANGE; the dummy variable is removed again.
        execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::SetEnvironmentVariable('AGY_FIXPACK_PATH_SYNC','1','User'); [Environment]::SetEnvironmentVariable('AGY_FIXPACK_PATH_SYNC',$null,'User')"], { windowsHide: true, stdio: "ignore", timeout: 15_000 });
      } catch {}
    },
  };
}

export function syncWindowsUserPath(shimDir: string, mode: "add" | "remove", runner: WindowsRegistryRunner = defaultWindowsRegistryRunner()): { changed: boolean; value: string } {
  const cur = runner.readUserPath() ?? { value: "", type: "REG_EXPAND_SZ" as const };
  const next = computeWindowsUserPath(cur.value, shimDir, mode);
  if (next === cur.value) return { changed: false, value: next };
  runner.writeUserPath(next, cur.type);
  runner.broadcast();
  return { changed: true, value: next };
}

/**
 * Installs a cross-platform PATH shim (`agy.ps1` + `agy.cmd` on Windows so PowerShell preserves
 * multiline arguments verbatim via `@args`, and `agy` 0o755 on Linux/macOS) inside `shimDir`.
 * Never modifies the native `agy` binary.
 */
export function installAgyShim(opts: ShimOptions = {}): AgyShimStatus {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? env["HOME"] ?? env["USERPROFILE"] ?? homedir();
  const shimDir = opts.shimDir ?? defaultShimDir(home);
  const repoRoot = opts.repoRoot ?? defaultRepoRoot();
  const entryScript = join(repoRoot, "bin", "agy-fixpack.ts");
  const bunBin = resolveBunBin(env, platform);
  const shimPath = join(shimDir, shimFileName(platform));

  mkdirSync(shimDir, { recursive: true });
  const realAgy = resolveRealAgyBinary({ shimDir, home, env, platform });
  if (platform === "win32") {
    writeFileAtomicShim(shimPath, buildWindowsShimContent(bunBin, entryScript, realAgy), 0o644, false);
    writeFileAtomicShim(join(shimDir, "agy.ps1"), buildWindowsPs1ShimContent(bunBin, entryScript, realAgy), 0o644, false);
    if (opts.manageWindowsPath !== false && (opts.windowsRegistry || env["AGY_FIXPACK_NO_PATH_EDIT"] !== "1")) {
      try {
        syncWindowsUserPath(shimDir, "add", opts.windowsRegistry);
      } catch {
        // status.onPath stays false and doctor/setup print the manual instruction
      }
    }
  } else {
    writeFileAtomicShim(shimPath, buildPosixShimContent(bunBin, entryScript, realAgy), 0o755, true);
  }

  return getAgyShimStatus({ home, shimDir, env, platform });
}

/**
 * Cleanly removes ONLY our managed shim files (verified via `AGY_FIXPACK_SHIM_MARKER`)
 * and removes `shimDir` if empty. Never deletes unrelated user executables.
 */
export function uninstallAgyShim(opts: ShimOptions = {}): { removed: boolean; status: AgyShimStatus } {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? env["HOME"] ?? env["USERPROFILE"] ?? homedir();
  const shimDir = opts.shimDir ?? defaultShimDir(home);
  const candidates =
    platform === "win32"
      ? [join(shimDir, shimFileName(platform)), join(shimDir, "agy.ps1")]
      : [join(shimDir, shimFileName(platform))];

  if (platform === "win32" && opts.manageWindowsPath !== false && (opts.windowsRegistry || env["AGY_FIXPACK_NO_PATH_EDIT"] !== "1")) {
    try {
      syncWindowsUserPath(shimDir, "remove", opts.windowsRegistry);
    } catch {}
  }
  let removed = false;
  for (const candidate of candidates) {
    if (existsSync(candidate) && isOurShimFile(candidate)) {
      rmSync(candidate, { force: true });
      removed = true;
    }
  }
  if (removed) {
    try {
      if (existsSync(shimDir) && readdirSync(shimDir).length === 0) {
        rmSync(shimDir, { recursive: true, force: true });
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    removed,
    status: getAgyShimStatus({ home, shimDir, env, platform }),
  };
}
