#!/usr/bin/env bun
// Per-feature install, uninstall, list, and configure CLI for agy-fixpack:
//   agy-fixpack feature list [--home ...] [--state-dir ...] [--cwd ...] [--lang zh|en] [--json]
//   agy-fixpack feature install <featureId> [--home ...] [--state-dir ...] [--cwd ...] [--lang zh|en] [--json]
//   agy-fixpack feature uninstall <featureId> [--home ...] [--state-dir ...] [--cwd ...] [--lang zh|en] [--json]
//   agy-fixpack feature config <featureId> --set key=val [--set k2=v2 ...]

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { detectCliLang, tr, type CliLang } from "./i18n.ts";
import {
  configureFeature,
  FEATURE_IDS,
  installSingleFeature,
  isValidFeatureId,
  listFeaturesStatus,
  uninstallSingleFeature,
  describeDaemonRestart,
} from "./installer.ts";

function parseArg(argv: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === flag) return argv[i + 1];
    if (a.startsWith(prefix)) return a.slice(prefix.length);
  }
  return undefined;
}

const FEATURE_VALUE_FLAGS = new Set(["--home", "--state-dir", "--cwd", "--project", "--lang", "--set", "--shim-dir"]);
const FEATURE_BOOL_FLAGS = new Set(["--json", "--help", "-h"]);

function validateFeatureArgs(argv: readonly string[], lang: CliLang): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (FEATURE_BOOL_FLAGS.has(a)) continue;
    if (FEATURE_VALUE_FLAGS.has(a)) {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return tr(lang, `Missing value for option "${a}".`, `选项 "${a}" 缺少参数值。`);
      }
      i += 1;
      continue;
    }
    const eqIdx = a.indexOf("=");
    if (eqIdx > 0 && FEATURE_VALUE_FLAGS.has(a.slice(0, eqIdx))) {
      if (a.slice(eqIdx + 1).length === 0) {
        return tr(lang, `Missing value for option "${a.slice(0, eqIdx)}".`, `选项 "${a.slice(0, eqIdx)}" 缺少参数值。`);
      }
      continue;
    }
    if (a.startsWith("-")) {
      return tr(lang, `Unknown option "${a}". Run \`agy-fixpack feature --help\`.`, `未知参数 "${a}"，请运行 \`agy-fixpack feature --help\` 查看用法。`);
    }
  }
  return null;
}

function collectSetPairs(argv: readonly string[]): { pairs: Record<string, string>; errors: string[] } {
  const pairs: Record<string, string> = {};
  const errors: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    let raw: string | null = null;
    if (arg === "--set" && i + 1 < argv.length) {
      raw = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith("--set=")) {
      raw = arg.slice("--set=".length);
    }
    if (raw === null) continue;
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      errors.push(`Invalid --set pair '${raw}'; expected key=value.`);
      continue;
    }
    pairs[raw.slice(0, eq).trim()] = raw.slice(eq + 1);
  }
  return { pairs, errors };
}

function collectPositionals(argv: readonly string[]): string[] {
  const positionals: string[] = [];
  const valueFlags = new Set(["--home", "--state-dir", "--cwd", "--project", "--lang", "--set", "--shim-dir"]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (valueFlags.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) continue;
    positionals.push(a);
  }
  return positionals;
}

function printUsage(lang: CliLang): void {
  console.log(
    tr(
      lang,
      `Usage: agy-fixpack feature <list|install|uninstall|config> [featureId] [options]
Features (${FEATURE_IDS.length}): ${FEATURE_IDS.join(", ")}
Options:
  --set key=val        Configuration pair (repeatable, for 'config')
  --home <dir>         Target home directory (default: OS home)
  --state-dir <dir>    Target state directory
  --cwd, --project <d> Project directory (for project rules / AGENTS.md)
  --shim-dir <dir>     Custom directory for agy PATH shim
  --lang <en|zh>       CLI language
  --json               JSON output
Example (optional Idle-to-Compact, off by default):
  agy-fixpack feature config keepalive --set compactOnMaxPings=true`,
      `用法: agy-fixpack feature <list|install|uninstall|config> [功能ID] [选项]
支持的功能 ID (共 ${FEATURE_IDS.length} 项): ${FEATURE_IDS.join(", ")}
选项:
  --set key=val        配置键值对 (可重复，用于 config)
  --home <dir>         指定 Home 目录 (默认系统 Home)
  --state-dir <dir>    指定状态目录
  --cwd, --project <d> 指定项目目录 (用于项目规则 / AGENTS.md)
  --shim-dir <dir>     指定 agy PATH 包装器安装目录
  --lang <en|zh>       界面语言
  --json               输出 JSON
示例（可选的空闲后压缩，默认关闭）:
  agy-fixpack feature config keepalive --set compactOnMaxPings=true`,
    ),
  );
}

export async function runFeatureCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const lang = detectCliLang(argv);
  const jsonMode = argv.includes("--json");

  if (argv.includes("--help") || argv.includes("-h")) {
    printUsage(lang);
    return 0;
  }

  const argErr = validateFeatureArgs(argv, lang);
  if (argErr) {
    if (jsonMode) console.log(JSON.stringify({ ok: false, errors: [argErr] }));
    else console.error(argErr);
    return 1;
  }

  const home = parseArg(argv, "--home");
  const stateDir = parseArg(argv, "--state-dir");
  const projectDir = parseArg(argv, "--cwd") ?? parseArg(argv, "--project");
  const shimDir = parseArg(argv, "--shim-dir");
  const positionals = collectPositionals(argv);
  const action = positionals[0] ?? "list";
  const target = positionals[1];

  const opts = { home, stateDir, projectDir, shimDir };

  if (action === "list") {
    const features = listFeaturesStatus(opts);
    if (jsonMode) {
      console.log(JSON.stringify({ ok: true, features }, null, 2));
      return 0;
    }
    console.log(tr(lang, "\n=== agy-fixpack Features (2-Tier, 10 Features) ===", "\n=== agy-fixpack 功能列表 (双层架构，共 10 项) ==="));
    for (const tier of [1, 2] as const) {
      console.log(
        tier === 1
          ? tr(lang, "\n  [Tier 1 — Native agy CLI Hooks, Rules & Status Bar]", "\n  [Tier 1 — 原生 agy CLI 钩子、规则与状态栏]")
          : tr(lang, "\n  [Tier 2 — Drop-in Runtime, Shim, Compaction & Keepalive]", "\n  [Tier 2 — 兼容包装器、压缩与缓存保活运行时]"),
      );
      for (const f of features.filter((x) => x.tier === tier)) {
        const stateLabel = f.enabled ? tr(lang, "ENABLED", "已启用") : tr(lang, "DISABLED", "未启用");
        const summary = lang === "zh" ? f.summaryZh : f.summaryEn;
        console.log(`    - ${f.id.padEnd(16)} [${stateLabel}]  ${summary}`);
      }
    }
    return 0;
  }

  if (!target || !isValidFeatureId(target)) {
    const msg = tr(
      lang,
      `Unknown or missing feature ID '${target ?? ""}'. Valid IDs: ${FEATURE_IDS.join(", ")}`,
      `未知或缺少功能 ID '${target ?? ""}'。可用 ID: ${FEATURE_IDS.join(", ")}`,
    );
    if (jsonMode) console.log(JSON.stringify({ ok: false, errors: [msg] }));
    else console.error(msg);
    return 1;
  }

  if (action === "install") {
    const res = installSingleFeature(target, opts);
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (!res.ok) {
      console.error(tr(lang, "Install failed:", "安装失败:"), res.errors.join("; "));
      return 1;
    }
    console.log(tr(lang, `[agy-fixpack] Installed feature '${target}'.`, `[agy-fixpack] 已安装并启用功能 '${target}'。`));
    if (res.feature) console.log(`  ${lang === "zh" ? res.feature.summaryZh : res.feature.summaryEn}`);
    const daemonLine = describeDaemonRestart(res.daemonRestart, lang === "zh" ? "zh" : "en");
    if (daemonLine) console.log(`  ${daemonLine}`);
    return 0;
  }

  if (action === "uninstall") {
    const res = uninstallSingleFeature(target, opts);
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (!res.ok) {
      console.error(tr(lang, "Uninstall failed:", "卸载失败:"), res.errors.join("; "));
      return 1;
    }
    console.log(tr(lang, `[agy-fixpack] Disabled/uninstalled feature '${target}'.`, `[agy-fixpack] 已停用/卸载功能 '${target}'。`));
    const daemonLine = describeDaemonRestart(res.daemonRestart, lang === "zh" ? "zh" : "en");
    if (daemonLine) console.log(`  ${daemonLine}`);
    return 0;
  }

  if (action === "config") {
    const { pairs, errors } = collectSetPairs(argv);
    if (errors.length > 0 || Object.keys(pairs).length === 0) {
      const msg = errors.length > 0
        ? errors.join("; ")
        : tr(lang, "Provide at least one --set key=value pair.", "请至少提供一个 --set key=value 参数。");
      if (jsonMode) console.log(JSON.stringify({ ok: false, errors: [msg] }));
      else console.error(msg);
      return 1;
    }
    const res = configureFeature(target, pairs, opts);
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (!res.ok) {
      const errText = res.errors.join("; ");
      console.error(
        tr(lang, "Configuration failed:", "配置失败:"),
        lang === "zh" && errText.includes("contextCap must be between")
          ? "contextCap 必须在 30,000 至 450,000 tokens 之间 (30k–450k，默认 400k)。"
          : errText,
      );
      return 1;
    }
    console.log(tr(lang, `[agy-fixpack] Updated '${target}' configuration.`, `[agy-fixpack] 已更新功能 '${target}' 的配置。`));
    if (res.feature) console.log(`  ${lang === "zh" ? res.feature.summaryZh : res.feature.summaryEn}`);
    for (const w of (lang === "zh" ? res.warningsZh : res.warningsEn) ?? []) console.warn(w);
    return 0;
  }

  printUsage(lang);
  return 1;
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
  const code = await runFeatureCli(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
