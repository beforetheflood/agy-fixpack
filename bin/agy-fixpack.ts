#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { detectCliLang, tr, type CliLang } from "../src/cli/i18n.ts";
import { runDoctorCli } from "../src/cli/doctor.ts";
import { runFeatureCli } from "../src/cli/feature.ts";
import { runOvisCli } from "../src/cli/ovis.ts";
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
      `agy-fixpack v${getPackageVersion()} — Standalone Antigravity CLI (agy) Harness Fixpack

Usage:
  agy-fixpack <command> [options]

Commands:
  setup       Interactive or preset setup wizard (--preset unattended|minimal --yes)
  feature     Install, uninstall, list, or configure individual features
  doctor      Audit toolchain, #1890 quota trap, Turn-0 budget, hook taint & cache TTL
  daemon      Start Tier-2 standalone headless daemon (400k compaction, Keepalive, Safety)
  ovis        Install, update, start, check, or uninstall optional Tier-3 Ovis UI
  uninstall   Cleanly remove agy-fixpack hooks/rules (or --feature <id>)
  help        Show this help message

Global options:
  --lang <en|zh>   Switch CLI display language (auto-detected from OS locale)
  --version, -v    Print version`,
      `agy-fixpack v${getPackageVersion()} — Antigravity CLI (agy) 全合一增强修复套件

用法:
  agy-fixpack <子命令> [选项]

子命令:
  setup       交互式或一键安装向导 (--preset unattended|minimal --yes)
  feature     独立安装、卸载、查看或配置单个功能模块
  doctor      诊断工具链、#1890 4倍配额陷阱、Turn-0 上下文预算与缓存存活直方图
  daemon      启动 Tier-2 独立无头守护进程 (400k 压缩、闭环缓存保活、安全哨兵)
  ovis        安装、更新、启动、查看或卸载可选 Tier-3 Ovis 控制面板
  uninstall   干净卸载全部插件配置 (或配合 --feature <id> 卸载单项功能)
  help        显示本帮助信息

全局选项:
  --lang <en|zh>   切换显示语言 (默认自动检测系统语言)
  --version, -v    显示版本号`,
    ),
  );
}

const args = process.argv.slice(2);
const lang = detectCliLang(args);
const first = args.find((a) => !a.startsWith("-")) ?? (args.includes("--version") || args.includes("-v") ? "--version" : "help");

if (args.includes("--version") || args.includes("-v")) {
  console.log(getPackageVersion());
  process.exit(0);
}

const idx = args.indexOf(first);
const rest = idx >= 0 ? [...args.slice(0, idx), ...args.slice(idx + 1)] : args;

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
  case "ovis":
    exitCode = await runOvisCli(rest);
    break;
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
