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

/**
 * cmd.exe decodes a batch file with the console's OEM code page (e.g. CP936), so non-ASCII bytes written as UTF-8
 * turn into garbage. Paths under the user profile are therefore written through %LOCALAPPDATA% / %APPDATA% /
 * %USERPROFILE% (which cmd.exe expands in UTF-16), and a literal `%` is doubled because batch files treat it as a
 * variable sigil.
 */
function batchPathLiteral(rawPath: string, env: Record<string, string | undefined>): string {
  const clean = rawPath.replace(/[\r\n"]/g, "");
  const lower = clean.toLowerCase();
  const vars = ["LOCALAPPDATA", "APPDATA", "USERPROFILE"]
    .map((name) => ({ name, value: (env[name] ?? "").replace(/[\\/]+$/, "") }))
    .filter((v) => v.value.length > 0 && !/[%"\r\n]/.test(v.value))
    .sort((a, b) => b.value.length - a.value.length);
  for (const v of vars) {
    const prefix = v.value.toLowerCase();
    if (lower === prefix || lower.startsWith(`${prefix}\\`) || lower.startsWith(`${prefix}/`)) {
      return `%${v.name}%${clean.slice(v.value.length).replace(/%/g, "%%")}`;
    }
  }
  return clean.replace(/%/g, "%%");
}

/**
 * agy.cmd uses labels and gotos instead of parenthesised blocks: %ERRORLEVEL% inside `( ... )` is expanded before
 * the block runs (the bypass branch always exited 0), and a `)` among the forwarded arguments closed the block early.
 */
export function buildWindowsShimContent(
  bunBin: string,
  entryScript: string,
  realAgy: string | null = null,
  env: Record<string, string | undefined> = {},
): string {
  const safeBun = batchPathLiteral(bunBin, env);
  const safeEntry = batchPathLiteral(entryScript, env);
  const safeReal = realAgy ? batchPathLiteral(realAgy, env) : "";
  const body = [
    // AGY_FIXPACK_BYPASS=1 runs the real agy directly, with no wrapper process in between.
    ...(safeReal
      ? [
          'if not "%AGY_FIXPACK_BYPASS%"=="1" goto agyfx_wrapper',
          `if not exist "${safeReal}" goto agyfx_wrapper`,
          `"${safeReal}" %*`,
          "goto agyfx_end",
        ]
      : []),
    ":agyfx_wrapper",
    `if not exist "${safeBun}" goto agyfx_path_bun`,
    `"${safeBun}" run "${safeEntry}" agy %*`,
    "goto agyfx_end",
    ":agyfx_path_bun",
    `bun run "${safeEntry}" agy %*`,
    ":agyfx_end",
  ];
  // A path that is still non-ASCII (e.g. a checkout outside the profile in a non-ASCII folder) is only read correctly
  // after switching the batch parser to UTF-8; the caller's code page is restored before exiting.
  const needsUtf8 = body.some((line) => /[^\x00-\x7f]/.test(line));
  return [
    "@echo off",
    `REM ${AGY_FIXPACK_SHIM_MARKER} - managed by agy-fixpack (Tier 2)`,
    "setlocal",
    ...(needsUtf8
      ? [
          'set "AGYFX_PREV_CP="',
          "for /f \"tokens=*\" %%a in ('chcp') do for %%b in (%%a) do set \"AGYFX_PREV_CP=%%b\"",
          "chcp 65001 >nul",
        ]
      : []),
    ...body,
    // ERRORLEVEL is read outside any block, before the code page is restored.
    'set "AGYFX_RC=%ERRORLEVEL%"',
    ...(needsUtf8 ? ['if defined AGYFX_PREV_CP chcp %AGYFX_PREV_CP:.=% >nul 2>&1'] : []),
    "exit /b %AGYFX_RC%",
    "",
  ].join("\r\n");
}

export function buildWindowsPs1ShimContent(bunBin: string, entryScript: string, realAgy: string | null = null): string {
  const safeBun = quotePowerShellSingle(bunBin.replace(/[\r\n]/g, ""));
  const safeEntry = quotePowerShellSingle(entryScript.replace(/[\r\n]/g, ""));
  const lines = [
    `# ${AGY_FIXPACK_SHIM_MARKER} - managed by agy-fixpack (Tier 2)`,
    ...(realAgy
      ? [
          `$real = ${quotePowerShellSingle(realAgy.replace(/[\r\n]/g, ""))}`,
          "if ($env:AGY_FIXPACK_BYPASS -eq '1' -and (Test-Path -LiteralPath $real)) { & $real @args; exit $LASTEXITCODE }",
        ]
      : []),
    `$bun = ${safeBun}`,
    `$entry = ${safeEntry}`,
    "if (-not (Test-Path -LiteralPath $bun)) {",
    // A missing bun must not fall through to `exit $LASTEXITCODE`, which is 0 when nothing ran.
    "  $found = Get-Command bun -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1",
    "  if (-not $found) { [Console]::Error.WriteLine('agy-fixpack: bun was not found on PATH'); exit 127 }",
    "  $bun = $found.Source",
    "}",
    "& $bun run $entry agy @args",
    "exit $LASTEXITCODE",
    "",
  ];
  // Windows PowerShell 5.1 reads a BOM-less script with the ANSI code page; the BOM keeps non-ASCII paths intact.
  return `\uFEFF${lines.join("\r\n")}`;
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
// Windows user PATH management. The shim only works when it precedes the real agy on PATH, and a printed
// hint is not enough in practice. We edit HKCU\Environment\Path through .NET's registry API in Windows PowerShell:
// the value is read unexpanded (REG_EXPAND_SZ entries such as %USERPROFILE%\bin survive), crosses the process
// boundary as UTF-8 base64 (reg.exe prints in the OEM code page and mangles non-ASCII entries), and the new value
// is handed over through an environment variable (UTF-16, no command-line quoting). Then WM_SETTINGCHANGE is
// broadcast so new terminals see it. Any read failure aborts the edit: the user PATH is only rewritten when its
// current value is known exactly.
// ---------------------------------------------------------------------------------------------

export interface WindowsRegistryRunner {
  /** Returns null ONLY when the Path value definitely does not exist; throws when it cannot be read. */
  readUserPath(): { value: string; type: "REG_SZ" | "REG_EXPAND_SZ" } | null;
  writeUserPath(value: string, type: "REG_SZ" | "REG_EXPAND_SZ"): void;
  broadcast(): void;
}

function normWinPathEntry(p: string): string {
  return p.trim().replace(/^"+|"+$/g, "").trim().replace(/[\\/]+$/, "").toLowerCase();
}

/** True when the user PATH already has the wanted shape, so nothing must be written back. */
function windowsUserPathAlreadySynced(prev: string, shimDir: string, mode: "add" | "remove"): boolean {
  const target = normWinPathEntry(shimDir);
  const entries = prev.split(";").filter((e) => e.trim().length > 0).map(normWinPathEntry);
  if (mode === "remove") return !entries.includes(target);
  return entries[0] === target && entries.indexOf(target, 1) < 0;
}

export type PowerShellRunner = (script: string, env?: Record<string, string>) => string;

function runWindowsPowerShell(script: string, env?: Record<string, string>): string {
  // The scripts contain no double quotes, so Windows PowerShell 5.1's command-line re-parsing cannot alter them.
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
    env: env ? { ...process.env, ...env } : process.env,
  });
}

const READ_USER_PATH_PS = [
  "$ErrorActionPreference='Stop'",
  "$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$false)",
  "if ($null -eq $k) { 'AGYFX-ABSENT'; exit 0 }",
  "if (-not ($k.GetValueNames() -contains 'Path')) { 'AGYFX-ABSENT'; exit 0 }",
  "$kind=$k.GetValueKind('Path').ToString()",
  "$v=[string]$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  "'AGYFX-OK ' + $kind + ' ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v))",
].join("; ");

function writeUserPathScript(kind: "String" | "ExpandString"): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$v=$env:AGYFX_NEW_USER_PATH",
    "if ($null -eq $v) { throw 'missing value' }",
    "$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    `$k.SetValue('Path',$v,[Microsoft.Win32.RegistryValueKind]::${kind})`,
    "$k.Close()",
    "'AGYFX-WRITTEN'",
  ].join("; ");
}

/** Parses the read script's output; throws on anything that is not a definite answer. */
export function parseUserPathReadOutput(out: string): { value: string; type: "REG_SZ" | "REG_EXPAND_SZ" } | null {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 1 && lines[0] === "AGYFX-ABSENT") return null;
  const m = lines.length === 1 ? /^AGYFX-OK (String|ExpandString)(?: ([A-Za-z0-9+/=]*))?$/.exec(lines[0]!) : null;
  if (!m) throw new Error(`Unexpected HKCU\\Environment\\Path read result: ${out.slice(0, 200)}`);
  return { value: Buffer.from(m[2] ?? "", "base64").toString("utf8"), type: m[1] === "ExpandString" ? "REG_EXPAND_SZ" : "REG_SZ" };
}

/** Pure helper: returns the new user PATH with `shimDir` first (add) or removed (remove). */
export function computeWindowsUserPath(prev: string, shimDir: string, mode: "add" | "remove"): string {
  const target = normWinPathEntry(shimDir);
  const entries = prev.split(";").filter((e) => e.trim().length > 0 && normWinPathEntry(e) !== target);
  return (mode === "add" ? [shimDir, ...entries] : entries).join(";");
}

export function defaultWindowsRegistryRunner(ps: PowerShellRunner = runWindowsPowerShell): WindowsRegistryRunner {
  return {
    readUserPath() {
      return parseUserPathReadOutput(ps(READ_USER_PATH_PS));
    },
    writeUserPath(value, type) {
      const out = ps(writeUserPathScript(type === "REG_SZ" ? "String" : "ExpandString"), { AGYFX_NEW_USER_PATH: value });
      if (!out.includes("AGYFX-WRITTEN")) throw new Error("Writing HKCU\\Environment\\Path did not complete.");
    },
    broadcast() {
      try {
        // Setting any user variable through .NET broadcasts WM_SETTINGCHANGE; the dummy variable is removed again.
        ps("[Environment]::SetEnvironmentVariable('AGY_FIXPACK_PATH_SYNC','1','User'); [Environment]::SetEnvironmentVariable('AGY_FIXPACK_PATH_SYNC',$null,'User')");
      } catch {}
    },
  };
}

export function syncWindowsUserPath(shimDir: string, mode: "add" | "remove", runner: WindowsRegistryRunner = defaultWindowsRegistryRunner()): { changed: boolean; value: string } {
  // A throwing read propagates to the caller: a PATH whose current value is unknown is never rewritten.
  const cur = runner.readUserPath() ?? { value: "", type: "REG_EXPAND_SZ" as const };
  if (windowsUserPathAlreadySynced(cur.value, shimDir, mode)) return { changed: false, value: cur.value };
  const next = computeWindowsUserPath(cur.value, shimDir, mode);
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
    writeFileAtomicShim(shimPath, buildWindowsShimContent(bunBin, entryScript, realAgy, env), 0o644, false);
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
