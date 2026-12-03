#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { detectCliLang, tr, type CliLang } from "../src/cli/i18n.ts";
import { runDoctorCli } from "../src/cli/doctor.ts";
import { runFeatureCli } from "../src/cli/feature.ts";
import { runSetupCli } from "../src/cli/setup.ts";
import { runUninstallCli } from "../src/cli/uninstall.ts";

function getPackageVersion(): string {
  try {
    const root = resolve(dirname(import.meta.path), "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "1.0.0";
  } catch {
    return "1.0.0";
  }
}

function printHelp(lang: CliLang): void {
  console.log(
    tr(
      lang,
      `agy-fixpack v${getPackageVersion()} — 2-Tier Antigravity CLI (agy) Harness Fixpack

Usage:
  agy-fixpack <command> [options]

Commands:
  setup       Interactive or preset setup wizard (--preset unattended|minimal --yes)
  feature     Install, uninstall, list, or configure any of the 10 features
  agy         Drop-in agy CLI wrapper (smart herdr reuse + headless -p compaction)
  daemon      Start Tier-2 headless daemon (30k-450k compaction, Keepalive, Safety)
  history     List a pane's conversations across compactions and print an earlier one
  doctor      Audit toolchain, statusline, agy-shim, #1890 quota trap & cache TTL
  uninstall   Cleanly remove agy-fixpack hooks, rules, statusline & shim (or --feature)
  help        Show this help message

Global options (for agy-fixpack commands; 'agy' forwards all flags verbatim):
  --lang <en|zh>   Switch CLI display language (auto-detected from OS locale)
  --version, -v    Print version`,
      `agy-fixpack v${getPackageVersion()} — Antigravity CLI (agy) 双层全合一增强修复套件

用法:
  agy-fixpack <子命令> [选项]

子命令:
  setup       交互式或一键安装向导 (--preset unattended|minimal --yes)
  feature     独立安装、卸载、查看或配置全部 10 项功能模块
  agy         100% 兼容原生 agy 的增强启动包装器 (智能复用 herdr + 无头 -p 压缩接力)
  daemon      启动 Tier-2 无头守护进程 (30k-450k 可调压缩、闭环保活、安全哨兵)
  history     列出窗格在多次压缩中的各段会话，并可打印之前的某一段
  doctor      诊断工具链、状态栏、agy-shim、#1890 4倍配额陷阱与缓存存活率
  uninstall   干净还原全部插件配置与状态栏 (或配合 --feature <id> 卸载单项)
  help        显示本帮助信息

全局选项 (注意: 'agy' 子命令会原封不动透传所有参数给原生 agy):
  --lang <en|zh>   切换显示语言 (默认自动检测系统语言)
  --version, -v    显示版本号`,
    ),
  );
}

const LEADING_VALUE_FLAGS = new Set([
  "--lang",
  "--state-dir",
  "--home",
  "--cwd",
  "--project",
  "--shim-dir",
  "--preset",
  "--feature",
  "--set",
  "--show",
]);

function findSubcommand(args: readonly string[]): { cmd: string | null; idx: number } {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (LEADING_VALUE_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) continue;
    return { cmd: a, idx: i };
  }
  return { cmd: null, idx: -1 };
}

const args = process.argv.slice(2);
const { cmd: subcommand, idx: subIdx } = findSubcommand(args);

// IMPORTANT: For `agy`, forward raw arguments verbatim without intercepting --help / --version / --lang
if (subcommand === "agy") {
  const rawAgyArgs = args.slice(subIdx + 1);
  const wrapperMod = (await import("../src/cli/agy-wrapper.ts")) as {
    runAgyWrapperCli?: (argv?: readonly string[]) => Promise<number>;
  };
  if (typeof wrapperMod.runAgyWrapperCli === "function") {
    const code = await wrapperMod.runAgyWrapperCli(rawAgyArgs);
    if (code !== 0) process.exit(code);
    process.exit(0);
  }
  console.error("agy-wrapper entrypoint is not available.");
  process.exit(1);
}

const lang = detectCliLang(args);

if (args.includes("--version") || args.includes("-v")) {
  console.log(getPackageVersion());
  process.exit(0);
}

const first = subcommand ?? "help";
const rest = subIdx >= 0 ? [...args.slice(0, subIdx), ...args.slice(subIdx + 1)] : args;

let exitCode = 0;
switch (first) {
  case "setup":
    exitCode = await runSetupCli(rest);
    break;
  case "uninstall":
    exitCode = await runUninstallCli(rest);
    break;
  case "feature":
    exitCode = await runFeatureCli(rest);
    break;
  case "doctor":
    exitCode = await runDoctorCli(rest);
    break;
  case "history": {
    const { runHistoryCli } = await import("../src/cli/history.ts");
    exitCode = await runHistoryCli(rest);
    break;
  }
  case "daemon": {
    const daemonMod = (await import("../src/cli/daemon.ts")) as {
      runDaemonCli?: (argv?: readonly string[]) => Promise<number>;
    };
    if (typeof daemonMod.runDaemonCli === "function") {
      exitCode = await daemonMod.runDaemonCli(rest);
    } else {
      console.error(tr(lang, "Daemon entrypoint not available.", "守护进程入口不可用。"));
      exitCode = 1;
    }
    break;
  }
  case "help":
  default:
    printHelp(lang);
    exitCode = first === "help" || args.includes("--help") || args.includes("-h") ? 0 : 1;
    break;
}

if (exitCode !== 0) process.exit(exitCode);
