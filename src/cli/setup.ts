#!/usr/bin/env bun
// Interactive GUI-like TUI & non-interactive setup CLI for agy-fixpack:
//   agy-fixpack setup [--preset unattended|minimal|tier1-only] [--yes] [--home ...] [--cwd ...] [--state-dir ...] [--lang zh|en]

import { stdin as input, stdout as output } from "node:process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ModuleSelections } from "../shared/types.ts";
import { detectCliLang, tr, type CliLang } from "./i18n.ts";
import { applyModuleSelections, describeDaemonRestart, PRESET_SELECTIONS } from "./installer.ts";
import { runSetupTui } from "./setup-tui.ts";

function parseArg(argv: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === flag) return argv[i + 1];
    if (a.startsWith(prefix)) return a.slice(prefix.length);
  }
  return undefined;
}

function printHelp(lang: CliLang): void {
  console.log(
    tr(
      lang,
      `Usage: agy-fixpack setup [options]

Interactive GUI-like TUI configurator (when run in a TTY) or non-interactive preset install.

Options:
  --preset <name>    Non-interactive preset: unattended | tier1-only | minimal
  --yes, -y          Confirm non-interactive install (defaults to preset "unattended")
  --home <dir>       Target home directory (default: OS home)
  --cwd, --project   Target project directory (default: current working directory)
  --state-dir <dir>  Target state directory (default: ~/.local/state/agy-fixpack)
  --shim-dir <dir>   Custom directory for optional agy PATH shim
  --lang <en|zh>     CLI language
  --help, -h         Show this help and exit without modifying any files`,
      `用法: agy-fixpack setup [选项]

在交互式终端中启动全屏类 GUI 配置面板；或在非交互模式下按指定预设安装。

选项:
  --preset <名称>    非交互预设: unattended | tier1-only | minimal
  --yes, -y          确认非交互安装（未指定 --preset 时默认使用 unattended）
  --home <目录>      指定 Home 目录（默认系统 Home）
  --cwd, --project   指定项目目录（默认当前工作目录）
  --state-dir <目录> 指定状态目录（默认 ~/.local/state/agy-fixpack）
  --shim-dir <目录>  指定可选 agy PATH 包装器安装目录
  --lang <en|zh>     界面语言
  --help, -h         仅显示帮助信息，不修改任何文件`,
    ),
  );
}

const SETUP_VALUE_FLAGS = new Set(["--preset", "--home", "--cwd", "--project", "--state-dir", "--shim-dir", "--lang"]);
const SETUP_BOOL_FLAGS = new Set(["--yes", "-y", "--help", "-h"]);

function validateSetupArgs(argv: readonly string[], lang: CliLang): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (SETUP_BOOL_FLAGS.has(a)) continue;
    if (SETUP_VALUE_FLAGS.has(a)) {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return tr(lang, `Missing value for option "${a}".`, `选项 "${a}" 缺少参数值。`);
      }
      i += 1;
      continue;
    }
    const eqIdx = a.indexOf("=");
    if (eqIdx > 0 && SETUP_VALUE_FLAGS.has(a.slice(0, eqIdx))) {
      if (a.slice(eqIdx + 1).length === 0) {
        return tr(lang, `Missing value for option "${a.slice(0, eqIdx)}".`, `选项 "${a.slice(0, eqIdx)}" 缺少参数值。`);
      }
      continue;
    }
    return tr(lang, `Unknown option "${a}". Run \`agy-fixpack setup --help\`.`, `未知参数 "${a}"，请运行 \`agy-fixpack setup --help\` 查看用法。`);
  }
  return null;
}

function printTierOverview(lang: CliLang): void {
  console.log(tr(lang, "  2-Tier Decoupled Architecture:", "  双层解耦架构:"));
  console.log(
    tr(
      lang,
      "    Tier 1 (Native CLI)    : `agy-fixpack setup` / `feature` / `doctor` / `uninstall` (hooks, rules & statusLine HUD)",
      "    Tier 1 (原生 CLI 增强) : `agy-fixpack setup` / `feature` / `doctor` / `uninstall` (钩子、规则与状态栏 HUD)",
    ),
  );
  console.log(
    tr(
      lang,
      "    Tier 2 (Drop-in Runtime): `agy-fixpack agy` / `agy-shim` + `daemon` (custom 30k-450k compaction & keepalive)",
      "    Tier 2 (兼容运行时)    : `agy-fixpack agy` / `agy-shim` + `daemon` (30k-450k 可调压缩与缓存保活)",
    ),
  );
}

function buildPresetSelections(presetName: "minimal" | "unattended" | "tier1-only"): {
  selections: ModuleSelections;
  manifestPreset: "minimal" | "unattended" | "custom";
} {
  if (presetName === "minimal") {
    return { selections: structuredClone(PRESET_SELECTIONS.minimal), manifestPreset: "minimal" };
  }
  if (presetName === "tier1-only") {
    const sel = structuredClone(PRESET_SELECTIONS.unattended);
    sel.moduleA.contextCompaction400k = false;
    sel.moduleA.keepaliveCacheWarm = false;
    sel.moduleE.safetyMonitor = false;
    sel.agyShim = false;
    return { selections: sel, manifestPreset: "custom" };
  }
  return { selections: structuredClone(PRESET_SELECTIONS.unattended), manifestPreset: "unattended" };
}

export async function runSetupCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const lang = detectCliLang(argv);
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp(lang);
    return 0;
  }

  const argErr = validateSetupArgs(argv, lang);
  if (argErr) {
    console.error(argErr);
    return 1;
  }

  const presetArg = parseArg(argv, "--preset");
  const yes = argv.includes("--yes") || argv.includes("-y");
  const home = parseArg(argv, "--home");
  const projectDir = parseArg(argv, "--cwd") ?? parseArg(argv, "--project") ?? process.cwd();
  const stateDir = parseArg(argv, "--state-dir");
  const shimDir = parseArg(argv, "--shim-dir");

  if (
    presetArg !== undefined &&
    presetArg !== "minimal" &&
    presetArg !== "unattended" &&
    presetArg !== "tier1-only"
  ) {
    console.error(
      tr(
        lang,
        `Invalid --preset value "${presetArg}". Expected "unattended", "tier1-only", or "minimal".`,
        `无效的 --preset 参数 "${presetArg}"，仅支持 "unattended"、"tier1-only" 或 "minimal"。`,
      ),
    );
    return 1;
  }

  // Non-interactive mode requires explicit --yes or --preset (never silently install on accidental piped stdin)
  if (yes || presetArg !== undefined) {
    const presetName =
      presetArg === "minimal" || presetArg === "tier1-only" ? presetArg : "unattended";
    const { selections, manifestPreset } = buildPresetSelections(presetName);
    const result = applyModuleSelections({
      selections,
      preset: manifestPreset,
      home,
      projectDir,
      stateDir,
      shimDir,
    });
    if (!result.ok) {
      console.error(tr(lang, "Setup failed:", "安装失败:"), result.errors.join("; "));
      return 1;
    }
    console.log(
      tr(
        lang,
        `\n[agy-fixpack] Installed preset "${presetName}" cleanly.`,
        `\n[agy-fixpack] 已成功安装预设 "${presetName}"。`,
      ),
    );
    console.log(`  ${tr(lang, "Hooks file", "Hooks 文件")} : ${result.manifest?.hooksFilePath}`);
    console.log(`  ${tr(lang, "Hook keys ", "已装 Hook ")} : ${result.manifest?.installedHookKeys.join(", ") || "none"}`);
    console.log(`  ${tr(lang, "Rules file", "规则文件  ")} : ${result.manifest?.rulesFilePath ?? "none"}`);
    console.log(`  ${tr(lang, "StatusLine", "状态栏 HUD")} : ${result.manifest?.statusLineInstalled ? "enabled" : "disabled"}`);
    for (const hint of result.externalHints) console.log(`  ${tr(lang, "Hint", "提示")}       : ${hint}`);
    const daemonLine = describeDaemonRestart(result.daemonRestart, lang);
    if (daemonLine) console.log(`  ${tr(lang, "Daemon    ", "守护进程  ")} : ${daemonLine}`);
    printTierOverview(lang);
    return 0;
  }

  if (!input.isTTY || !output.isTTY) {
    console.error(
      tr(
        lang,
        "Interactive setup requires a TTY. Pass `--preset unattended|tier1-only|minimal` or `--yes` for non-interactive install.",
        "交互式配置面板需要 TTY 终端。非交互安装请显式传入 `--preset unattended|tier1-only|minimal` 或 `--yes`。",
      ),
    );
    return 1;
  }

  // Interactive TTY: launch full-screen GUI-like ANSI TUI Studio Configurator
  return runSetupTui(lang, { home, projectDir, stateDir, shimDir });
}

function isMainModule(): boolean {
  if (typeof import.meta.main === "boolean") return import.meta.main;
  if (!process.argv[1]) return false;
  const target = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === "win32"
    ? import.meta.url.toLowerCase() === target.toLowerCase()
    : import.meta.url === target;
}

if (isMainModule()) {
  const code = await runSetupCli(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
