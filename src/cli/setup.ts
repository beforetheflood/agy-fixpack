#!/usr/bin/env bun
// Interactive & non-interactive setup wizard for agy-fixpack:
//   agy-fixpack setup [--preset unattended|minimal] [--yes] [--home ...] [--cwd ...] [--state-dir ...] [--lang zh|en]

import { stdin as input, stdout as output } from "node:process";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import type { ModuleBChoice, ModuleDChoice, ModuleSelections, RulesTargetChoice, StatusLinePreset } from "../shared/types.ts";
import { detectCliLang, tr, type CliLang } from "./i18n.ts";
import {
  applyModuleSelections,
  configureFeature,
  FEATURE_IDS,
  getEffectiveSelections,
  installSingleFeature,
  isValidFeatureId,
  listFeaturesStatus,
  PRESET_SELECTIONS,
  uninstallSingleFeature,
} from "./installer.ts";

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

async function runPerFeatureInteractiveMenu(
  rl: ReturnType<typeof createInterface>,
  lang: CliLang,
  opts: { home?: string; stateDir?: string; projectDir: string },
): Promise<void> {
  for (;;) {
    const features = listFeaturesStatus(opts);
    console.log(tr(lang, "\n-- Per-Feature Install / Uninstall / Configure (11 Features) --", "\n-- 逐项功能安装 / 卸载 / 配置 (共 11 项) --"));
    features.forEach((f, idx) => {
      const badge = f.enabled ? tr(lang, "ON ", "开启") : tr(lang, "OFF", "关闭");
      const summary = lang === "zh" ? f.summaryZh : f.summaryEn;
      console.log(`  ${String(idx + 1).padStart(2)}) [T${f.tier} ${badge}] ${f.id.padEnd(16)} - ${summary}`);
    });
    const rawPick = (
      await rl.question(
        tr(
          lang,
          "\nPick feature number/ID (or Enter/q to finish): ",
          "\n输入功能序号或 ID（直接回车或输入 q 结束）: ",
        ),
      )
    ).trim();
    if (!rawPick || rawPick.toLowerCase() === "q") break;

    const num = Number(rawPick);
    const featureId =
      Number.isInteger(num) && num >= 1 && num <= FEATURE_IDS.length
        ? FEATURE_IDS[num - 1]!
        : isValidFeatureId(rawPick)
          ? rawPick
          : null;
    if (!featureId) {
      console.log(tr(lang, "Invalid selection.", "无效选择。"));
      continue;
    }

    const action = (
      await rl.question(
        tr(
          lang,
          `Action for '${featureId}': [1] Install/Enable  [2] Uninstall/Disable  [3] Configure (key=val): `,
          `对 '${featureId}' 执行: [1] 安装/启用  [2] 卸载/停用  [3] 修改配置 (key=val): `,
        ),
      )
    ).trim();

    if (action === "1") {
      const res = installSingleFeature(featureId, opts);
      console.log(res.ok ? tr(lang, `Enabled ${featureId}.`, `已启用 ${featureId}。`) : res.errors.join("; "));
    } else if (action === "2") {
      const res = uninstallSingleFeature(featureId, opts);
      console.log(res.ok ? tr(lang, `Disabled ${featureId}.`, `已停用 ${featureId}。`) : res.errors.join("; "));
    } else if (action === "3") {
      const kvRaw = (
        await rl.question(
          tr(
            lang,
            "Enter space-separated key=value pairs (e.g. preset=full or contextCap=350000): ",
            "输入空格分隔的 key=value 参数 (例如 preset=full 或 contextCap=350000): ",
          ),
        )
      ).trim();
      const updates: Record<string, string> = {};
      for (const part of kvRaw.split(/\s+/).filter(Boolean)) {
        const eq = part.indexOf("=");
        if (eq > 0) updates[part.slice(0, eq)] = part.slice(eq + 1);
      }
      if (Object.keys(updates).length === 0) {
        console.log(tr(lang, "No valid key=value pairs entered.", "未输入有效的 key=value 参数。"));
        continue;
      }
      const res = configureFeature(featureId, updates, opts);
      console.log(res.ok ? tr(lang, `Updated ${featureId}.`, `已更新 ${featureId}。`) : res.errors.join("; "));
    }
  }
}

export async function runSetupCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const lang = detectCliLang(argv);
  const presetArg = parseArg(argv, "--preset");
  const yes = argv.includes("--yes") || argv.includes("-y");
  const home = parseArg(argv, "--home");
  const projectDir = parseArg(argv, "--cwd") ?? parseArg(argv, "--project") ?? process.cwd();
  const stateDir = parseArg(argv, "--state-dir");

  if (presetArg !== undefined && presetArg !== "minimal" && presetArg !== "unattended") {
    console.error(
      tr(
        lang,
        `Invalid --preset value "${presetArg}". Expected "minimal" or "unattended".`,
        `无效的 --preset 参数 "${presetArg}"，仅支持 "minimal" 或 "unattended"。`,
      ),
    );
    return 1;
  }

  if (yes || presetArg !== undefined) {
    const presetName = presetArg === "minimal" ? "minimal" : "unattended";
    const selections = structuredClone(PRESET_SELECTIONS[presetName]);
    const result = applyModuleSelections({ selections, preset: presetName, home, projectDir, stateDir });
    if (!result.ok) {
      console.error(tr(lang, "Setup failed:", "安装失败:"), result.errors.join("; "));
      return 1;
    }
    console.log(tr(lang, `\n[agy-fixpack] Installed preset "${presetName}" cleanly.`, `\n[agy-fixpack] 已成功安装预设 "${presetName}"。`));
    console.log(`  ${tr(lang, "Hooks file", "Hooks 文件")} : ${result.manifest?.hooksFilePath}`);
    console.log(`  ${tr(lang, "Hook keys ", "已装 Hook ")} : ${result.manifest?.installedHookKeys.join(", ") || "none"}`);
    console.log(`  ${tr(lang, "Rules file", "规则文件  ")} : ${result.manifest?.rulesFilePath ?? "none"}`);
    console.log(`  ${tr(lang, "StatusLine", "状态栏 HUD")} : ${result.manifest?.statusLineInstalled ? "enabled" : "disabled"}`);
    for (const hint of result.externalHints) console.log(`  ${tr(lang, "Hint", "提示")}       : ${hint}`);
    printTierOverview(lang);
    return 0;
  }

  const rl = createInterface({ input, output });
  try {
    console.log(tr(lang, "\n=== agy-fixpack Modular Setup Wizard (Antigravity Only) ===", "\n=== agy-fixpack 模块化安装向导 (仅作用于 Antigravity CLI) ==="));
    printTierOverview(lang);
    const base: ModuleSelections = getEffectiveSelections(stateDir);

    const presetAns = (
      await rl.question(
        tr(
          lang,
          "\nChoose mode: [1] Unattended Recommended, [2] Minimal, [3] Custom Modules, [4] Per-feature Manager (default 1): ",
          "\n选择模式: [1] 无人值守推荐, [2] 极简模式, [3] 自定义模块, [4] 逐项功能管理 (默认 1): ",
        ),
      )
    ).trim();

    if (presetAns === "4") {
      await runPerFeatureInteractiveMenu(rl, lang, { home, stateDir, projectDir });
      return 0;
    }

    let selections: ModuleSelections;
    let preset: "minimal" | "unattended" | "custom" = "unattended";

    if (presetAns === "2") {
      preset = "minimal";
      selections = structuredClone(PRESET_SELECTIONS.minimal);
    } else if (presetAns === "3") {
      preset = "custom";
      selections = base;

      const askBool = async (label: string, current: boolean): Promise<boolean> => {
        const ans = (await rl.question(`${label} [${current ? "Y/n" : "y/N"}]: `)).trim().toLowerCase();
        if (!ans) return current;
        return ans === "y" || ans === "yes";
      };

      console.log(tr(lang, "\n-- StatusLine HUD (Tier 1) --", "\n-- 状态栏 HUD (Tier 1) --"));
      const curSl = selections.statusline ?? { enabled: true, preset: "balanced" as StatusLinePreset, stackWithDefault: false };
      curSl.enabled = await askBool(tr(lang, "Enable responsive CLI statusLine HUD", "启用自适应终端状态栏 HUD"), curSl.enabled);
      if (curSl.enabled) {
        const pAns = (await rl.question(tr(lang, `  Preset [1] compact [2] balanced [3] full (current: ${curSl.preset}): `, `  样式预设 [1] compact [2] balanced [3] full (当前: ${curSl.preset}): `))).trim();
        const pMap: Record<string, StatusLinePreset> = { "1": "compact", "2": "balanced", "3": "full" };
        if (pMap[pAns]) curSl.preset = pMap[pAns]!;
        curSl.stackWithDefault = await askBool(tr(lang, "  Stack with native agy default status line", "  叠加保留原生 agy 默认状态栏"), curSl.stackWithDefault);
      }
      selections.statusline = curSl;

      console.log(tr(lang, "\n-- Module A: Context Compaction & Keepalive --", "\n-- 模块 A: 上下文压缩与缓存保活 --"));
      selections.moduleA.contextCompaction400k = await askBool(
        tr(lang, "Customizable 100k-450k (default 400k) 4-layer compaction", "启用可自定义 100k-450k (默认 400k) 四层无损压缩"),
        selections.moduleA.contextCompaction400k,
      );
      console.log(tr(lang, "  Compaction Summarizer Mode:", "  摘要器后端选择:"));
      console.log(tr(lang, "    1) in-session-cached  — Live agy session model (warm cache) + Hydrogen fallback [Recommended]", "    1) in-session-cached  — 会话内原模型复用缓存摘要 + Hydrogen 兜底 [推荐]"));
      console.log(tr(lang, "    2) agy-cli            — Standalone agy CLI (Gemini 4 Hydrogen Medium)", "    2) agy-cli            — 独立 agy CLI (Gemini 4 Hydrogen Medium)"));
      console.log(tr(lang, "    3) openai-compatible  — Custom OpenAI-compatible API", "    3) openai-compatible  — 外部 OpenAI 兼容接口"));
      const sumMap: Record<string, ModuleSelections["moduleA"]["summarizerMode"]> = {
        "1": "in-session-cached",
        "2": "agy-cli",
        "3": "openai-compatible",
      };
      const sumAns = (await rl.question(`  [1-3] (${selections.moduleA.summarizerMode}): `)).trim();
      if (sumMap[sumAns]) selections.moduleA.summarizerMode = sumMap[sumAns]!;
      if (selections.moduleA.summarizerMode !== "openai-compatible") {
        const modelAns = (await rl.question(`  ${tr(lang, "Fallback/CLI agy model", "兜底/CLI 模型")} (${selections.moduleA.summarizerModel}): `)).trim();
        if (modelAns) selections.moduleA.summarizerModel = modelAns;
      }
      selections.moduleA.subagentBudgetGuard = await askBool(
        tr(lang, "Subagent PreInvocation guard (340k warn / cap stop)", "子代理 340k 预警 / 上限熔断守卫"),
        selections.moduleA.subagentBudgetGuard,
      );
      selections.moduleA.keepaliveCacheWarm = await askBool(
        tr(lang, "Silent cache keep-warm (Gemini 4: 195s / Claude: 270s -> 120s on miss -> abort, >=120k ROI)", "闭环缓存保活 (Gemini 4: 195s / Claude: 270s -> 失效降级 120s -> 再失停止)"),
        selections.moduleA.keepaliveCacheWarm,
      );

      console.log(tr(lang, "\n-- Module B: Output Filtering & Telemetry --", "\n-- 模块 B: 命令输出瘦身与日志审计 --"));
      console.log("  1) none");
      console.log(tr(lang, "  2) builtin-output-cap (Active <=7.9 KB command output cap, 0 Turn-0 token cost)", "  2) builtin-output-cap (内置 <=7.9 KB 命令输出精简，零 Turn-0 提示词开销)"));
      console.log("  3) agy-fast");
      console.log("  4) agy-dart");
      const bMap: Record<string, ModuleBChoice> = {
        "1": "none",
        "2": "builtin-output-cap",
        "3": "agy-fast",
        "4": "agy-dart",
      };
      const bAns = (await rl.question(`[1-4] (${selections.moduleB}): `)).trim();
      if (bMap[bAns]) selections.moduleB = bMap[bAns]!;

      console.log(tr(lang, "\n-- Module C: Isolated Rules --", "\n-- 模块 C: 隔离规则注入 --"));
      console.log("  1) ~/.gemini/config/rules/agy-fixpack.md (global-rule)");
      console.log("  2) .agents/rules/agy-fixpack.md (project-rule)");
      console.log("  3) AGENTS.md fenced block (fenced-agents-md)");
      const cMap: Record<string, RulesTargetChoice> = {
        "1": "global-rule",
        "2": "project-rule",
        "3": "fenced-agents-md",
      };
      const cAns = (await rl.question(`[1-3] (${selections.moduleC.target}): `)).trim();
      if (cMap[cAns]) selections.moduleC.target = cMap[cAns]!;
      selections.moduleC.fastIo = await askBool(tr(lang, "Enable fast I/O & multimodal delegation rules", "启用高效 I/O 与多模态子代理规则"), selections.moduleC.fastIo);
      selections.moduleC.unattendedDiscipline = await askBool(tr(lang, "Enable verification & 3-strike root-cause rule", "启用验证与三振根因排查纪律"), selections.moduleC.unattendedDiscipline);
      selections.moduleC.subagentIsolation = await askBool(tr(lang, "Enable subagent isolation rule", "启用子代理上下文隔离规则"), selections.moduleC.subagentIsolation);
      selections.moduleC.narrateProgress = await askBool(tr(lang, "Enable concise progress narration rule (~35 tokens)", "启用简洁 1 行进度播报规则 (~35 tokens)"), selections.moduleC.narrateProgress !== false);

      console.log(tr(lang, "\n-- Module D: Unattended Permission Strategy --", "\n-- 模块 D: 无人值守权限守卫 --"));
      console.log("  1) unchanged  2) smart-pretooluse-gate  3) herdr-skip-perms-blacklist");
      const dMap: Record<string, ModuleDChoice> = {
        "1": "unchanged",
        "2": "smart-pretooluse-gate",
        "3": "herdr-skip-perms-blacklist",
      };
      const dAns = (await rl.question(`[1-3] (${selections.moduleD}): `)).trim();
      if (dMap[dAns]) selections.moduleD = dMap[dAns]!;

      console.log(tr(lang, "\n-- Module E & Tier 2 Shim --", "\n-- 模块 E 与 Tier 2 兼容包装器 --"));
      selections.moduleE.stopTestGate = await askBool(tr(lang, "Stop hook continuation/test gate (max 3 retries)", "Stop 钩子延续与测试门禁 (最多 3 次重试)"), selections.moduleE.stopTestGate);
      selections.moduleE.safetyMonitor = await askBool(tr(lang, "Background 429, silent burn & cloud risk monitor", "后台 429 限流、静默空转与云端风险哨兵"), selections.moduleE.safetyMonitor);
      selections.agyShim = await askBool(tr(lang, "Install Tier-2 agy PATH shim (auto-hosts plain terminals & headless -p compaction)", "安装 Tier-2 agy PATH 包装器 (自动托管普通终端与 -p 无头压缩接力)"), selections.agyShim === true);
    } else {
      preset = "unattended";
      selections = structuredClone(PRESET_SELECTIONS.unattended);
    }

    const result = applyModuleSelections({ selections, preset, home, projectDir, stateDir });
    if (!result.ok) {
      console.error(tr(lang, "\nSetup failed:", "\n安装失败:"), result.errors.join("; "));
      return 1;
    }
    console.log(tr(lang, `\n[agy-fixpack] Setup complete (preset: ${preset}).`, `\n[agy-fixpack] 安装完成 (预设: ${preset})。`));
    console.log(`  ${tr(lang, "Hooks file", "Hooks 文件")} : ${result.manifest?.hooksFilePath}`);
    console.log(`  ${tr(lang, "Hook keys ", "已装 Hook ")} : ${result.manifest?.installedHookKeys.join(", ") || "none"}`);
    console.log(`  ${tr(lang, "Rules file", "规则文件  ")} : ${result.manifest?.rulesFilePath ?? "none"}`);
    console.log(`  ${tr(lang, "StatusLine", "状态栏 HUD")} : ${result.manifest?.statusLineInstalled ? "enabled" : "disabled"}`);
    for (const hint of result.externalHints) console.log(`  ${tr(lang, "Hint", "提示")}       : ${hint}`);
    console.log(tr(lang, "  Next       : Run `agy-fixpack doctor` to audit your environment.", "  下一步     : 运行 `agy-fixpack doctor` 检查环境健康度。"));
    return 0;
  } finally {
    rl.close();
  }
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
