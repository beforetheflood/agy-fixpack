#!/usr/bin/env bun
// Tier 3 Ovis manager for agy-fixpack:
//   agy-fixpack ovis install|update|start|status|uninstall [--dir <path>] [--ovis-source <repoOrPath>] [--commit <sha>|--latest] [--skip-build] [--purge] [--lang zh|en] [--json]

import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { detectCliLang, tr, type CliLang } from "./i18n.ts";

export interface OvisTargetManifest {
  repo: string;
  branch: string;
  commit: string;
  pluginDir: string;
  patchFile: string;
}

export interface OvisCommandOptions {
  action: "install" | "update" | "start" | "status" | "uninstall";
  dir?: string;
  ovisSource?: string;
  commit?: string;
  latest?: boolean;
  skipBuild?: boolean;
  purge?: boolean;
  packageRoot?: string;
}

export interface OvisCommandResult {
  ok: boolean;
  action: OvisCommandOptions["action"];
  dir: string;
  commit: string | null;
  patchApplied: boolean;
  pluginSynced: boolean;
  built: boolean;
  message: string;
}

export function resolvePackageRoot(): string {
  return resolve(dirname(import.meta.path), "..", "..");
}

export function defaultOvisInstallDir(home: string = homedir()): string {
  if (process.env["AGY_FIXPACK_OVIS_DIR"]) return process.env["AGY_FIXPACK_OVIS_DIR"];
  return join(home, ".local", "share", "agy-fixpack", "ovis");
}

export function readOvisTarget(packageRoot: string = resolvePackageRoot()): OvisTargetManifest {
  const path = join(packageRoot, "patches", "ovis-target.json");
  return JSON.parse(readFileSync(path, "utf8")) as OvisTargetManifest;
}

function runGit(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

function isPatchApplied(ovisDir: string, patchAbsPath: string): boolean {
  const res = runGit(ovisDir, ["apply", "--reverse", "--check", patchAbsPath]);
  return res.status === 0;
}

function syncPluginFiles(packageRoot: string, ovisDir: string, pluginRelDir: string): void {
  const dest = join(ovisDir, pluginRelDir);
  mkdirSync(dest, { recursive: true });

  const copyDir = (srcSub: string, dstSub: string): void => {
    const src = join(packageRoot, srcSub);
    const dst = join(dest, dstSub);
    if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
    cpSync(src, dst, { recursive: true });
  };

  copyDir("src/shared", "shared");
  copyDir("src/hooks", "hooks");
  copyDir("src/core", "core");
  copyDir("ovis-plugin/server", "server");
  copyDir("ovis-plugin/web", "web");
  if (existsSync(join(packageRoot, "ovis-plugin/tests"))) {
    copyDir("ovis-plugin/tests", "tests");
  }

  const cliDest = join(dest, "cli");
  mkdirSync(cliDest, { recursive: true });
  cpSync(join(packageRoot, "src/cli/installer.ts"), join(cliDest, "installer.ts"));
  cpSync(join(packageRoot, "src/cli/rules-templates.ts"), join(cliDest, "rules-templates.ts"));
  cpSync(join(packageRoot, "ovis-plugin/manifest.json"), join(dest, "manifest.json"));
}

function runBunInDir(cwd: string, args: string[]): void {
  const bunBin = process.execPath.toLowerCase().includes("bun") ? process.execPath : "bun";
  execFileSync(bunBin, args, { cwd, stdio: "inherit", windowsHide: true });
}

export function runOvisCommand(opts: OvisCommandOptions, lang: CliLang = "en"): OvisCommandResult {
  const pkgRoot = opts.packageRoot ?? resolvePackageRoot();
  const target = readOvisTarget(pkgRoot);
  const ovisDir = resolve(opts.dir ?? defaultOvisInstallDir());
  const patchAbsPath = join(pkgRoot, target.patchFile);
  const pluginAbsDir = join(ovisDir, target.pluginDir);

  if (opts.action === "status") {
    const hasRepo = existsSync(join(ovisDir, ".git"));
    const head = hasRepo ? runGit(ovisDir, ["rev-parse", "HEAD"]) : null;
    const commit = head && head.status === 0 ? head.stdout : null;
    const patchApplied = hasRepo && existsSync(patchAbsPath) ? isPatchApplied(ovisDir, patchAbsPath) : false;
    const pluginSynced = existsSync(join(pluginAbsDir, "manifest.json"));
    const built = existsSync(join(ovisDir, "dist", "index.html"));
    return {
      ok: true,
      action: "status",
      dir: ovisDir,
      commit,
      patchApplied,
      pluginSynced,
      built,
      message: hasRepo
        ? tr(
            lang,
            `Ovis checkout found (${commit?.slice(0, 8) ?? "unknown"}), patch=${patchApplied}, plugin=${pluginSynced}, built=${built}.`,
            `已检测到 Ovis 目录 (${commit?.slice(0, 8) ?? "未知"}), 补丁=${patchApplied}, 插件=${pluginSynced}, 构建=${built}。`,
          )
        : tr(lang, `Ovis is not installed at ${ovisDir}.`, `尚未在 ${ovisDir} 安装 Ovis。`),
    };
  }

  if (opts.action === "uninstall") {
    if (!existsSync(ovisDir)) {
      return {
        ok: true,
        action: "uninstall",
        dir: ovisDir,
        commit: null,
        patchApplied: false,
        pluginSynced: false,
        built: false,
        message: tr(lang, `Nothing to uninstall at ${ovisDir}.`, `${ovisDir} 无需卸载。`),
      };
    }

    if (existsSync(join(ovisDir, ".git")) && existsSync(patchAbsPath) && isPatchApplied(ovisDir, patchAbsPath)) {
      const rev = runGit(ovisDir, ["apply", "-R", patchAbsPath]);
      if (rev.status !== 0) {
        return {
          ok: false,
          action: "uninstall",
          dir: ovisDir,
          commit: null,
          patchApplied: true,
          pluginSynced: existsSync(pluginAbsDir),
          built: existsSync(join(ovisDir, "dist")),
          message: `git apply -R failed: ${rev.stderr || rev.stdout}`,
        };
      }
    }

    if (existsSync(pluginAbsDir)) {
      rmSync(pluginAbsDir, { recursive: true, force: true });
    }
    if (opts.purge) {
      rmSync(ovisDir, { recursive: true, force: true });
    }

    return {
      ok: true,
      action: "uninstall",
      dir: ovisDir,
      commit: null,
      patchApplied: false,
      pluginSynced: false,
      built: false,
      message: tr(
        lang,
        opts.purge ? `Purged Ovis installation at ${ovisDir}.` : `Reverted Ovis host patch and removed ${target.pluginDir}.`,
        opts.purge ? `已彻底清理 ${ovisDir}。` : `已干净还原 Ovis 宿主补丁并移除 ${target.pluginDir}。`,
      ),
    };
  }

  if (opts.action === "start") {
    if (!existsSync(ovisDir) || !existsSync(join(pluginAbsDir, "manifest.json"))) {
      return {
        ok: false,
        action: "start",
        dir: ovisDir,
        commit: null,
        patchApplied: false,
        pluginSynced: false,
        built: false,
        message: tr(lang, `Ovis is not installed at ${ovisDir}. Run 'agy-fixpack ovis install' first.`, `未在 ${ovisDir} 安装 Ovis，请先执行 'agy-fixpack ovis install'。`),
      };
    }
    runBunInDir(ovisDir, ["run", "server"]);
    return {
      ok: true,
      action: "start",
      dir: ovisDir,
      commit: null,
      patchApplied: true,
      pluginSynced: true,
      built: existsSync(join(ovisDir, "dist")),
      message: tr(lang, "Ovis server exited cleanly.", "Ovis 服务已正常退出。"),
    };
  }

  // install | update
  const source = opts.ovisSource ?? target.repo;
  if (!existsSync(join(ovisDir, ".git"))) {
    mkdirSync(dirname(ovisDir), { recursive: true });
    const clone = spawnSync("git", ["clone", "--branch", target.branch, source, ovisDir], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (clone.status !== 0) {
      // Fallback clone without --branch if custom local source uses a different default branch
      const fallbackClone = spawnSync("git", ["clone", source, ovisDir], {
        encoding: "utf8",
        windowsHide: true,
      });
      if (fallbackClone.status !== 0) {
        return {
          ok: false,
          action: opts.action,
          dir: ovisDir,
          commit: null,
          patchApplied: false,
          pluginSynced: false,
          built: false,
          message: `git clone failed: ${(fallbackClone.stderr || clone.stderr || "").trim()}`,
        };
      }
    }
  } else if (opts.action === "update") {
    // Revert existing patch cleanly before pulling/switching commits
    if (existsSync(patchAbsPath) && isPatchApplied(ovisDir, patchAbsPath)) {
      const rev = runGit(ovisDir, ["apply", "-R", patchAbsPath]);
      if (rev.status !== 0) {
        return {
          ok: false,
          action: "update",
          dir: ovisDir,
          commit: null,
          patchApplied: true,
          pluginSynced: existsSync(pluginAbsDir),
          built: false,
          message: `Failed to revert patch before update: ${rev.stderr || rev.stdout}`,
        };
      }
    }
    runGit(ovisDir, ["fetch", "--all", "--tags"]);
  }

  const desiredCommit = opts.latest ? null : (opts.commit ?? (opts.ovisSource ? null : target.commit));
  if (desiredCommit) {
    const chk = runGit(ovisDir, ["checkout", "--detach", desiredCommit]);
    if (chk.status !== 0) {
      return {
        ok: false,
        action: opts.action,
        dir: ovisDir,
        commit: null,
        patchApplied: false,
        pluginSynced: false,
        built: false,
        message: `git checkout ${desiredCommit} failed: ${chk.stderr || chk.stdout}`,
      };
    }
  } else if (opts.action === "update") {
    runGit(ovisDir, ["pull", "--ff-only"]);
  }

  syncPluginFiles(pkgRoot, ovisDir, target.pluginDir);

  if (!isPatchApplied(ovisDir, patchAbsPath)) {
    const check = runGit(ovisDir, ["apply", "--check", patchAbsPath]);
    if (check.status !== 0) {
      return {
        ok: false,
        action: opts.action,
        dir: ovisDir,
        commit: null,
        patchApplied: false,
        pluginSynced: true,
        built: false,
        message: `Patch conflict applying ${target.patchFile}: ${check.stderr || check.stdout}`,
      };
    }
    const apply = runGit(ovisDir, ["apply", patchAbsPath]);
    if (apply.status !== 0) {
      return {
        ok: false,
        action: opts.action,
        dir: ovisDir,
        commit: null,
        patchApplied: false,
        pluginSynced: true,
        built: false,
        message: `git apply failed: ${apply.stderr || apply.stdout}`,
      };
    }
  }

  let built = false;
  if (!opts.skipBuild) {
    runBunInDir(ovisDir, ["install"]);
    runBunInDir(ovisDir, ["run", "build"]);
    built = true;
  }

  const head = runGit(ovisDir, ["rev-parse", "HEAD"]);
  return {
    ok: true,
    action: opts.action,
    dir: ovisDir,
    commit: head.status === 0 ? head.stdout : null,
    patchApplied: true,
    pluginSynced: true,
    built,
    message: tr(
      lang,
      `Ovis Tier 3 ${opts.action} succeeded at ${ovisDir}.`,
      `Ovis Tier 3 (${opts.action}) 已在 ${ovisDir} 完成配置。`,
    ),
  };
}

function parseArg(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0) return undefined;
  return argv[idx + 1];
}

function collectPositionals(argv: readonly string[]): string[] {
  const out: string[] = [];
  const valueFlags = new Set(["--dir", "--ovis-source", "--commit", "--lang"]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (valueFlags.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) continue;
    out.push(a);
  }
  return out;
}

export async function runOvisCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const lang = detectCliLang(argv);
  const jsonMode = argv.includes("--json");
  const pos = collectPositionals(argv);
  const action = (pos[0] ?? "status") as OvisCommandOptions["action"];

  if (!["install", "update", "start", "status", "uninstall"].includes(action) || argv.includes("--help") || argv.includes("-h")) {
    console.log(
      tr(
        lang,
        "Usage: agy-fixpack ovis <install|update|start|status|uninstall> [--dir <path>] [--ovis-source <repoOrPath>] [--commit <sha>|--latest] [--skip-build] [--purge] [--lang zh|en] [--json]",
        "用法: agy-fixpack ovis <install|update|start|status|uninstall> [--dir <路径>] [--ovis-source <仓库或本地路径>] [--commit <sha>|--latest] [--skip-build] [--purge] [--lang zh|en] [--json]",
      ),
    );
    return argv.includes("--help") || argv.includes("-h") ? 0 : 1;
  }

  const res = runOvisCommand(
    {
      action,
      dir: parseArg(argv, "--dir"),
      ovisSource: parseArg(argv, "--ovis-source"),
      commit: parseArg(argv, "--commit"),
      latest: argv.includes("--latest"),
      skipBuild: argv.includes("--skip-build"),
      purge: argv.includes("--purge"),
    },
    lang,
  );
  if (jsonMode) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(res.message);
  }
  return res.ok ? 0 : 1;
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
  const code = await runOvisCli(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
