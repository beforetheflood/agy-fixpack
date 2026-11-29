#!/usr/bin/env bun
// Clean one-command or per-feature uninstall for agy-fixpack:
//   agy-fixpack uninstall [--feature <id>] [--home <dir>] [--cwd <dir>] [--state-dir <dir>] [--lang zh|en] [--json]

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { detectCliLang, tr } from "./i18n.ts";
import { isValidFeatureId, uninstallAll, uninstallSingleFeature } from "./installer.ts";

function parseArg(argv: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === flag) return argv[i + 1];
    if (a.startsWith(prefix)) return a.slice(prefix.length);
  }
  return undefined;
}

function printHelp(lang: "en" | "zh"): void {
  console.log(
    tr(
      lang,
      `Usage: agy-fixpack uninstall [options]

Cleanly removes agy-fixpack hooks, managed rules, statusLine, PATH shim, and stops the background daemon.

Options:
  --feature <id>     Uninstall/disable a single feature instead of full uninstall
  --home <dir>       Target home directory (default: OS home)
  --cwd, --project   Target project directory (for project rules / AGENTS.md)
  --state-dir <dir>  Target state directory
  --shim-dir <dir>   Custom agy PATH shim directory
  --lang <en|zh>     CLI language
  --json             JSON output
  --help, -h         Show this help and exit without modifying any files`,
      `用法: agy-fixpack uninstall [选项]

干净移除 agy-fixpack 的 Hook、受管规则、状态栏、PATH 包装器并停止后台守护进程。

选项:
  --feature <ID>     仅停用/卸载指定功能，而非完整卸载
  --home <目录>      指定 Home 目录（默认系统 Home）
  --cwd, --project   指定项目目录（用于清理项目规则 / AGENTS.md）
  --state-dir <目录> 指定状态目录
  --shim-dir <目录>  指定 agy PATH 包装器目录
  --lang <en|zh>     界面语言
  --json             输出 JSON
  --help, -h         仅显示帮助信息，绝不修改任何文件`,
    ),
  );
}

const UNINSTALL_VALUE_FLAGS = new Set(["--feature", "--home", "--cwd", "--project", "--state-dir", "--shim-dir", "--lang"]);
const UNINSTALL_BOOL_FLAGS = new Set(["--json", "--yes", "-y", "--help", "-h"]);

function validateUninstallArgs(argv: readonly string[], lang: "en" | "zh"): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (UNINSTALL_BOOL_FLAGS.has(a)) continue;
    if (UNINSTALL_VALUE_FLAGS.has(a)) {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return tr(lang, `Missing value for option "${a}".`, `选项 "${a}" 缺少参数值。`);
      }
      i += 1;
      continue;
    }
    const eqIdx = a.indexOf("=");
    if (eqIdx > 0 && UNINSTALL_VALUE_FLAGS.has(a.slice(0, eqIdx))) {
      if (a.slice(eqIdx + 1).length === 0) {
        return tr(lang, `Missing value for option "${a.slice(0, eqIdx)}".`, `选项 "${a.slice(0, eqIdx)}" 缺少参数值。`);
      }
      continue;
    }
    return tr(lang, `Unknown option "${a}". Run \`agy-fixpack uninstall --help\`.`, `未知参数 "${a}"，请运行 \`agy-fixpack uninstall --help\` 查看用法。`);
  }
  return null;
}

export async function runUninstallCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const lang = detectCliLang(argv);
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp(lang);
    return 0;
  }
  const argErr = validateUninstallArgs(argv, lang);
  if (argErr) {
    console.error(argErr);
    return 1;
  }

  const jsonMode = argv.includes("--json");
  const featureId = parseArg(argv, "--feature");
  const home = parseArg(argv, "--home");
  const projectDir = parseArg(argv, "--cwd") ?? parseArg(argv, "--project");
  const stateDir = parseArg(argv, "--state-dir");
  const shimDir = parseArg(argv, "--shim-dir");

  if (featureId !== undefined) {
    if (!isValidFeatureId(featureId)) {
      const msg = tr(lang, `Unknown feature ID '${featureId}'.`, `未知功能 ID '${featureId}'。`);
      if (jsonMode) console.log(JSON.stringify({ ok: false, errors: [msg] }));
      else console.error(msg);
      return 1;
    }
    const res = uninstallSingleFeature(featureId, { home, projectDir, stateDir, shimDir });
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (!res.ok) {
      console.error(res.errors.join("; "));
      return 1;
    }
    console.log(
      tr(
        lang,
        `[agy-fixpack] Uninstalled/disabled feature '${featureId}'. User hooks and other features untouched.`,
        `[agy-fixpack] 已停用/卸载功能 '${featureId}'，其他功能与用户自定义 Hook 保持不变。`,
      ),
    );
    return 0;
  }

  const res = uninstallAll({ home, projectDir, stateDir, shimDir });
  if (jsonMode) {
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }
  if (!res.ok) {
    console.error(`[agy-fixpack] ${tr(lang, "Uninstall aborted", "卸载已中止")}: ${res.errors.join("; ")}`);
    return 1;
  }
  const daemonStatus =
    res.stoppedDaemonPid !== null
      ? `pid=${res.stoppedDaemonPid}`
      : res.stillRunningDaemonPid !== null
        ? `still running pid=${res.stillRunningDaemonPid}`
        : "none";
  console.log(tr(lang, "[agy-fixpack] Uninstall complete.", "[agy-fixpack] 卸载完成。"));
  console.log(`  ${tr(lang, "Removed hook keys", "移除的 Hook 键")} : ${res.removedHooks.join(", ") || "none"}`);
  console.log(`  ${tr(lang, "Cleaned rules    ", "清理的规则文件")} : ${res.cleanedRulesPath ?? "none"}`);
  console.log(`  ${tr(lang, "StatusLine reset ", "状态栏恢复/移除")} : restored=${res.statusLineRestored}, removed=${res.statusLineRemoved}`);
  console.log(`  ${tr(lang, "Removed agy-shim ", "移除 agy-shim  ")} : ${res.shimRemoved}`);
  console.log(`  ${tr(lang, "Stopped daemon   ", "停止后台守护进程")} : ${daemonStatus}`);
  console.log(`  ${tr(lang, "Removed manifest ", "移除配置清单  ")} : ${res.removedManifest}`);
  console.log(
    tr(
      lang,
      "  Note: Runtime logs & daily stats remain under `~/.local/state/agy-fixpack` (safe to delete manually if no longer needed).",
      "  提示：运行日志与每日统计保留在 `~/.local/state/agy-fixpack`（若不再需要可手动删除）。",
    ),
  );
  console.log(
    tr(
      lang,
      "  Non-agy harnesses (Claude Code / Codex / OpenCode / Pi) and user hooks were untouched.",
      "  其他代理工具 (Claude Code / Codex / OpenCode / Pi) 与您的自定义配置均未受影响。",
    ),
  );
  return 0;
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
  const code = await runUninstallCli(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
