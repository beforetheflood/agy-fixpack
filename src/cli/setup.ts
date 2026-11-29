#!/usr/bin/env bun
// Interactive GUI-like TUI & non-interactive setup CLI for agy-fixpack:
//   agy-fixpack setup [--preset unattended|minimal|tier1-only] [--yes] [--home ...] [--cwd ...] [--state-dir ...] [--lang zh|en]

import { stdin as input, stdout as output } from "node:process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ModuleSelections } from "../shared/types.ts";
import { detectCliLang, tr, type CliLang } from "./i18n.ts";
import { applyModuleSelections, PRESET_SELECTIONS } from "./installer.ts";
import { runSetupTui } from "./setup-tui.ts";

function parseArg(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0) return undefined;
  return argv[idx + 1];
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
      "    Tier 2 (Drop-in Runtime): `agy-fixpack agy` / `agy-shim` + `daemon` (custom 100k-450k compaction & keepalive)",
      "    Tier 2 (兼容运行时)    : `agy-fixpack agy` / `agy-shim` + `daemon` (100k-450k 可调压缩与缓存保活)",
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

  // Non-interactive mode (--yes or --preset, or non-TTY pipe)
  if (yes || presetArg !== undefined || !input.isTTY || !output.isTTY) {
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
    printTierOverview(lang);
    return 0;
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
