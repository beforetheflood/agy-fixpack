#!/usr/bin/env node
// Pure-Node thin launcher for AGY Fixpack (`npx agy-fixpack ...` / `npm i -g agy-fixpack`).
// Detects Bun across PATH and standard user-space install paths; if Bun is missing, prints
// clear bilingual installation instructions and exits 1 without modifying any files.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function findBunBinary(env = process.env, platform = process.platform) {
  const names = platform === "win32" ? ["bun.exe", "bun.cmd", "bun"] : ["bun"];
  const pathVal = env.PATH || env.Path || "";
  for (const dir of pathVal.split(delimiter)) {
    const cleanDir = dir.trim().replace(/^"+|"+$/g, "");
    if (!cleanDir) continue;
    for (const name of names) {
      const candidate = join(cleanDir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  const fallbacks =
    platform === "win32"
      ? [join(home, ".bun", "bin", "bun.exe")]
      : [join(home, ".bun", "bin", "bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"];
  for (const candidate of fallbacks) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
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
const res = spawnSync(bunBin, ["run", entryTs, ...argv], {
  stdio: "inherit",
  env: process.env,
});
if (res.error) {
  console.error(`[agy-fixpack] Failed to launch Bun (${bunBin}): ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 0);
