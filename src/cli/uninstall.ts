#!/usr/bin/env bun
// Clean one-command or per-feature uninstall for agy-fixpack:
//   agy-fixpack uninstall [--feature <id>] [--home <dir>] [--cwd <dir>] [--state-dir <dir>] [--lang zh|en] [--json]

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { detectCliLang, tr } from "./i18n.ts";
import { isValidFeatureId, uninstallAll, uninstallSingleFeature } from "./installer.ts";

function parseArg(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0) return undefined;
  return argv[idx + 1];
}

export async function runUninstallCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const lang = detectCliLang(argv);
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
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return 0;
  }
  console.log(tr(lang, "[agy-fixpack] Uninstall complete.", "[agy-fixpack] 卸载完成。"));
  console.log(`  ${tr(lang, "Removed hook keys", "移除的 Hook 键")} : ${res.removedHooks.join(", ") || "none"}`);
  console.log(`  ${tr(lang, "Cleaned rules    ", "清理的规则文件")} : ${res.cleanedRulesPath ?? "none"}`);
  console.log(`  ${tr(lang, "StatusLine reset ", "状态栏恢复/移除")} : restored=${res.statusLineRestored}, removed=${res.statusLineRemoved}`);
  console.log(`  ${tr(lang, "Removed agy-shim ", "移除 agy-shim  ")} : ${res.shimRemoved}`);
  console.log(`  ${tr(lang, "Stopped daemon   ", "停止后台守护进程")} : ${res.stoppedDaemonPid !== null ? `pid=${res.stoppedDaemonPid}` : "none"}`);
  console.log(`  ${tr(lang, "Removed manifest ", "移除配置清单  ")} : ${res.removedManifest}`);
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
