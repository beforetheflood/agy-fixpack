#!/usr/bin/env node
// Pure-Node thin launcher for AGY Fixpack (`npx agy-fixpack ...` / `npm i -g agy-fixpack`).
// Detects Bun across PATH and standard user-space install paths; if Bun is missing, prints
// clear bilingual installation instructions and exits 1 without modifying any files.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

function pathEntries(env, platform) {
  const pathKey = platform === "win32" ? Object.keys(env).find((k) => k.toLowerCase() === "path") : "PATH";
  const pathVal = (pathKey ? env[pathKey] : undefined) || env.PATH || env.Path || "";
  return pathVal
    .split(platform === "win32" ? ";" : ":")
    .map((dir) => dir.trim().replace(/^"+|"+$/g, ""))
    .filter(Boolean);
}

/**
 * A real executable is preferred over a batch shim anywhere on PATH: Node >= 18.20.2 / 20.12.2 refuses to spawn
 * .cmd/.bat files without a shell (EINVAL), and the shell route needs careful escaping.
 */
export function findBunBinary(env = process.env, platform = process.platform, exists = existsSync) {
  const { join } = platform === "win32" ? win32 : posix;
  const dirs = pathEntries(env, platform);
  const exeNames = platform === "win32" ? ["bun.exe", "bun"] : ["bun"];
  for (const dir of dirs) {
    for (const name of exeNames) {
      const candidate = join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  const fallbacks =
    platform === "win32"
      ? [join(home, ".bun", "bin", "bun.exe")]
      : [join(home, ".bun", "bin", "bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"];
  for (const candidate of fallbacks) {
    if (exists(candidate)) return candidate;
  }
  if (platform === "win32") {
    for (const dir of dirs) {
      const candidate = join(dir, "bun.cmd");
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/** npm's cmd-shim (`"%dp0%\node_modules\bun\bin\bun.exe" %*`) points at the real bun.exe: run that directly. */
export function resolveBatchShimTarget(cmdPath, readFile = (p) => readFileSync(p, "utf8"), exists = existsSync) {
  let text;
  try {
    text = readFile(cmdPath);
  } catch {
    return null;
  }
  const m = /"%(?:dp0%|~dp0)\\?([^"%\r\n]*?\.exe)"/i.exec(text);
  if (!m) return null;
  // A batch shim is a Windows file: always use Windows path rules for it.
  const target = win32.join(win32.dirname(cmdPath), ...m[1].split(/[\\/]+/).filter(Boolean));
  return exists(target) ? target : null;
}

const CMD_META_RE = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdArgument(arg) {
  // MSVC argv quoting, then caret-escape every cmd.exe metacharacter twice: once for the `cmd /c` line and once
  // more because the batch file re-parses `%*`.
  let s = String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  s = `"${s}"`;
  return s.replace(CMD_META_RE, "^$1").replace(CMD_META_RE, "^$1");
}

/** Returns the spawn parameters that start Bun with `args`, routing a batch shim through cmd.exe when unavoidable. */
export function buildBunLaunch(bunBin, args, platform = process.platform, env = process.env, deps = {}) {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(bunBin)) {
    const direct = resolveBatchShimTarget(bunBin, deps.readFile, deps.exists);
    if (direct) return { file: direct, args, options: {} };
    const line = [bunBin.replace(CMD_META_RE, "^$1"), ...args.map(escapeCmdArgument)].join(" ");
    return {
      file: env.ComSpec || env.COMSPEC || "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      options: { windowsVerbatimArguments: true },
    };
  }
  return { file: bunBin, args, options: {} };
}

function isZhLocale(argv, env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--lang" && argv[i + 1]) return argv[i + 1].toLowerCase().startsWith("zh");
    if (a.startsWith("--lang=")) return a.slice("--lang=".length).toLowerCase().startsWith("zh");
  }
  const loc = env.AGY_FIXPACK_LANG || env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
  return loc.toLowerCase().startsWith("zh");
}

function main() {
  const argv = process.argv.slice(2);
  const bunBin = findBunBinary(process.env, process.platform);
  if (!bunBin) {
    const zh = isZhLocale(argv, process.env);
    if (zh) {
      console.error(
        [
          "[agy-fixpack] 未检测到 Bun 运行时（AGY Fixpack CLI 需要 Bun >= 1.1）。",
          "请先安装 Bun，然后重新运行刚才的命令：",
          process.platform === "win32"
            ? '  Windows (PowerShell): powershell -c "irm bun.sh/install.ps1 | iex"'
            : "  macOS / Linux:        curl -fsSL https://bun.sh/install | bash",
          "  官网: https://bun.sh",
        ].join("\n"),
      );
    } else {
      console.error(
        [
          "[agy-fixpack] Bun runtime was not found (AGY Fixpack CLI requires Bun >= 1.1).",
          "Install Bun first, then re-run your command:",
          process.platform === "win32"
            ? '  Windows (PowerShell): powershell -c "irm bun.sh/install.ps1 | iex"'
            : "  macOS / Linux:        curl -fsSL https://bun.sh/install | bash",
          "  Website: https://bun.sh",
        ].join("\n"),
      );
    }
    process.exit(1);
  }

  const entryTs = resolve(dirname(fileURLToPath(import.meta.url)), "agy-fixpack.ts");
  const launch = buildBunLaunch(bunBin, ["run", entryTs, ...argv]);
  const res = spawnSync(launch.file, launch.args, {
    stdio: "inherit",
    env: process.env,
    ...launch.options,
  });
  if (res.error) {
    console.error(`[agy-fixpack] Failed to launch Bun (${bunBin}): ${res.error.message}`);
    process.exit(1);
  }
  process.exit(res.status ?? 0);
}

// The helpers above are imported by tests; running as the CLI is the default whenever this cannot be ruled out.
function isMainModule() {
  if (!process.argv[1]) return true;
  try {
    // npm links the bin on POSIX, so compare real paths.
    const a = realpathSync(resolve(process.argv[1]));
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return true;
  }
}

if (isMainModule()) main();
