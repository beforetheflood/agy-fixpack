import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { AgyStore, HerdrPane, HookInstallStatus, ModuleBChoice, ModuleDChoice } from "../shared/types.ts";
import { getAgyFixpackState, isAgyFixpackServerInitialized, resolveAgyFixpackPluginDir } from "./state.ts";

export interface SessionStartBindingRecord {
  version: number;
  sessionId: string;
  root: string;
  transcriptPath: string;
  paneId: string | null;
  pid: number;
  pidSource?: "agy-env" | "agy-ancestor" | "none" | "hook-ppid";
  cwd: string | null;
  updatedAt: number;
  isoTime?: string;
}

export const AGY_FIXPACK_HOOK_PREFIX = "agy-fixpack-";
export const LEGACY_HOOK_PREFIX = "agy-next-";

export function agyHooksFilePath(home: string = homedir()): string {
  return join(home, ".gemini", "config", "hooks.json");
}

export function agySettingsFilePath(home: string = homedir()): string {
  return join(home, ".gemini", "antigravity-cli", "settings.json");
}

export interface StatusLineInstallStatus {
  settingsFilePath: string;
  installed: boolean;
  command: string | null;
  stackWithDefault: boolean;
}

export function agyBindingDir(stateDir?: string): string {
  if (process.env["AGY_FIXPACK_BINDING_DIR"]) return process.env["AGY_FIXPACK_BINDING_DIR"];
  return join(resolveAgyFixpackPluginDir(stateDir ?? getAgyFixpackState().stateDir), "bindings");
}

export function pluginHooksDir(): string {
  return resolve(dirname(import.meta.path), "..", "hooks");
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    // EPERM means process exists but owned by another permission level; ESRCH means dead
    return code === "EPERM";
  }
}

function readBindingFile(filePath: string): SessionStartBindingRecord | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<SessionStartBindingRecord>;
    if (
      typeof raw.sessionId !== "string" ||
      typeof raw.transcriptPath !== "string" ||
      typeof raw.root !== "string" ||
      typeof raw.updatedAt !== "number"
    ) {
      return null;
    }
    return {
      version: raw.version ?? 1,
      sessionId: raw.sessionId,
      root: raw.root,
      transcriptPath: raw.transcriptPath,
      paneId: typeof raw.paneId === "string" ? raw.paneId : null,
      pid: typeof raw.pid === "number" ? raw.pid : 0,
      pidSource:
        raw.pidSource === "agy-env" || raw.pidSource === "agy-ancestor" || raw.pidSource === "none" || raw.pidSource === "hook-ppid"
          ? raw.pidSource
          : undefined,
      cwd: typeof raw.cwd === "string" ? raw.cwd : null,
      updatedAt: raw.updatedAt,
      isoTime: raw.isoTime,
    };
  } catch {
    return null;
  }
}

/**
 * 0ms SessionStart hook lookup for the Tier-2 daemon.
 * Strictly returns `null` for any non-agy pane, uninitialized unit-test runs (unless explicit stateDir passed),
 * expired bindings, missing transcript files, or dead recorded PIDs, allowing clean fallback.
 */
export function resolveAgyStoreFromHook(
  pane: HerdrPane,
  options?: { stateDir?: string; maxAgeMs?: number },
): AgyStore | null {
  if (pane.agent !== "agy") return null;
  if (!options?.stateDir && !process.env["AGY_FIXPACK_BINDING_DIR"] && !isAgyFixpackServerInitialized()) {
    return null;
  }
  const maxAgeMs = options?.maxAgeMs ?? 12 * 60 * 60 * 1000;
  const dir = agyBindingDir(options?.stateDir);
  const safePane = pane.pane_id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const record = readBindingFile(join(dir, `pane-${safePane}.json`));
  if (!record) return null;
  if (Date.now() - record.updatedAt > maxAgeMs) return null;
  if (!existsSync(record.transcriptPath)) return null;
  // Only check PID liveness when the recorded PID is known to be agy itself (not a short-lived cmd.exe/sh hook runner).
  if (record.pid > 1 && (record.pidSource === "agy-env" || record.pidSource === "agy-ancestor") && !isProcessAlive(record.pid)) {
    return null;
  }

  try {
    getAgyFixpackState(options?.stateDir).observePaneSession(
      pane.pane_id,
      record.sessionId,
      record.transcriptPath,
      // agy's own working directory (SessionStart payload) wins over the herdr pane's launch directory.
      record.cwd ?? pane.foreground_cwd ?? pane.cwd,
    );
  } catch {
    // Non-fatal
  }

  return {
    root: record.root,
    session: record.sessionId,
    path: record.transcriptPath,
    pid: record.pid > 1 ? record.pid : 0,
    started: `hook:${record.updatedAt}`,
    cwd: record.cwd ?? null,
  };
}

export interface AgyHookCommandHandler {
  type?: "command";
  command: string;
  timeout?: number;
}

export interface AgyHookMatcherGroup {
  matcher: string;
  hooks: AgyHookCommandHandler[];
}

export interface AgyNamedHookSpec {
  enabled?: boolean;
  SessionStart?: AgyHookCommandHandler[];
  PreToolUse?: AgyHookMatcherGroup[];
  PostToolUse?: AgyHookMatcherGroup[];
  PreInvocation?: AgyHookCommandHandler[];
  PostInvocation?: AgyHookCommandHandler[];
  Stop?: AgyHookCommandHandler[];
}

type HooksFileMap = Record<string, AgyNamedHookSpec | unknown>;

/**
 * Strictly distinguishes `ENOENT` or empty/whitespace-only files (starts clean `{}`),
 * strips a leading UTF-8 BOM (common on Windows PowerShell 5.1), and throws on corrupt
 * JSON or non-object top-level values rather than silently overwriting user config.
 */
export function readJsonObjectFile(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Refusing to modify unparseable ${filePath}: ${err instanceof Error ? err.message : String(err)}. Fix the JSON syntax first.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Refusing to modify ${filePath}: top-level value must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function readHooksJsonStrict(filePath: string): HooksFileMap {
  return readJsonObjectFile(filePath);
}

function readHooksJsonLenient(filePath: string): HooksFileMap {
  try {
    return readHooksJsonStrict(filePath);
  } catch {
    return {};
  }
}

function writeRawAtomic(filePath: string, rawContent: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, rawContent, "utf8");
    renameSync(tmp, filePath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function writeHooksJson(filePath: string, data: HooksFileMap): void {
  writeRawAtomic(filePath, JSON.stringify(data, null, 2) + "\n");
}

function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function rawBackupPath(stateDir: string | undefined, kind: "hooks" | "settings"): string | null {
  if (!stateDir) return null;
  return join(resolveAgyFixpackPluginDir(stateDir), "backups", `${kind}.orig.raw`);
}

function snapshotOriginalFileOnce(filePath: string, stateDir: string | undefined, kind: "hooks" | "settings"): void {
  const backupFile = rawBackupPath(stateDir, kind);
  if (!backupFile || existsSync(backupFile) || !existsSync(filePath)) return;
  try {
    writeRawAtomic(backupFile, readFileSync(filePath, "utf8"));
  } catch {
    // non-fatal
  }
}

function writeJsonWithByteExactRestore(
  filePath: string,
  data: HooksFileMap,
  stateDir: string | undefined,
  kind: "hooks" | "settings",
): void {
  const backupFile = rawBackupPath(stateDir, kind);
  if (backupFile && existsSync(backupFile)) {
    try {
      const rawOriginal = readFileSync(backupFile, "utf8");
      // A UTF-8 BOM (common for files saved by Windows PowerShell 5.1) is kept, not treated as corruption.
      const bom = rawOriginal.startsWith("\uFEFF") ? "\uFEFF" : "";
      const parsedOriginal = JSON.parse(rawOriginal.slice(bom.length));
      if (canonicalJson(parsedOriginal) === canonicalJson(data)) {
        writeRawAtomic(filePath, rawOriginal);
        try { rmSync(backupFile, { force: true }); } catch {}
        return;
      }
      // User modified other keys after install: preserve their edits and keep original EOL style
      const eol = rawOriginal.includes("\r\n") ? "\r\n" : "\n";
      writeRawAtomic(filePath, bom + (JSON.stringify(data, null, 2) + "\n").replace(/\n/g, eol));
      try { rmSync(backupFile, { force: true }); } catch {}
      return;
    } catch {
      try { rmSync(backupFile, { force: true }); } catch {}
    }
  }
  writeHooksJson(filePath, data);
}

function isManagedOrLegacyKey(key: string): boolean {
  return key.startsWith(AGY_FIXPACK_HOOK_PREFIX) || key.startsWith(LEGACY_HOOK_PREFIX);
}

function collectManagedKeys(config: HooksFileMap): string[] {
  return Object.keys(config)
    .filter((key) => key.startsWith(AGY_FIXPACK_HOOK_PREFIX))
    .sort();
}

export function getHookInstallStatus(home: string = homedir()): HookInstallStatus {
  const hooksFilePath = agyHooksFilePath(home);
  const config = readHooksJsonLenient(hooksFilePath);
  const installedKeys = collectManagedKeys(config);
  const keySet = new Set(installedKeys);
  const sessionStartInstalled = keySet.has("agy-fixpack-session-start");
  const compactRestoreInstalled = keySet.has("agy-fixpack-compact-restore");
  const autoApproveInstalled = keySet.has("agy-fixpack-auto-approve");
  const outputFilterInstalled = keySet.has("agy-fixpack-output-filter");
  const stopGuardInstalled = keySet.has("agy-fixpack-stop-guard");

  return {
    hooksFilePath,
    installed: installedKeys.length > 0,
    sessionStartInstalled,
    compactRestoreInstalled,
    autoApproveInstalled,
    outputFilterInstalled,
    stopGuardInstalled,
    installedKeys,
  };
}

export interface InstallHooksOptions {
  home?: string;
  stateDir?: string;
  sessionStart?: boolean;
  moduleB?: ModuleBChoice;
  outputCapBytes?: number;
  /** Opt-in: the output filter also wraps build/test/install commands (they then run outside agy's sandbox). */
  wrapBuildCommands?: boolean;
  moduleD?: ModuleDChoice;
  llmJudgeEnabled?: boolean;
  llmJudgeTimeoutMs?: number;
  /** stopGuard.timeoutSec; the Stop hook gets 15 s more so agy never kills it while the command still runs. */
  stopGuardTimeoutSec?: number;
  stopGuard?: boolean;
  /** PreInvocation hook that adds workspace state once after each native compaction (CHECKPOINT). */
  compactRestore?: boolean;
  /** Test seams for the Windows command-line strategy (default: the running platform and a real 8.3 lookup). */
  platform?: NodeJS.Platform;
  windowsShortPath?: (absPath: string) => string | null;
}

export interface ShellQuoteOptions {
  platform?: NodeJS.Platform;
  windowsShortPath?: (absPath: string) => string | null;
}

// ---------------------------------------------------------------------------------------------
// Windows hook / statusLine command lines
//
// agy runs hook and statusLine commands with Go's exec.Command("cmd.exe", "/c", command). Go escapes every `"`
// inside the command as `\"`; cmd.exe keeps the backslash and node's argv parser then sees a literal quote, so a
// double-quoted path ends in MODULE_NOT_FOUND. No double-quoted form survives, so on Windows every path must be
// passed without quotes:
//   1. a path without spaces or cmd metacharacters is used as is;
//   2. otherwise its 8.3 short form (directories are created first, as 8.3 names only exist for existing entries;
//      the file name itself is kept long when it is already safe, so `agy-statusline.mjs` stays recognisable);
//   3. otherwise (8.3 names disabled, typical on D:/E: volumes) a tiny launcher .mjs is written into the state dir
//      and the command becomes `node <launcher>`; the launcher holds the real paths as a JS string literal (UTF-8,
//      no shell quoting at all) and imports the real hook with the intended argv;
//   4. only when even the launcher path cannot be expressed without quotes, the old double-quoted form is used.
// ---------------------------------------------------------------------------------------------

const CMD_UNSAFE_RE = /[\s"&|<>^()%!;,=']/;

function isCmdBareSafe(value: string): boolean {
  return value.length > 0 && !CMD_UNSAFE_RE.test(value) && !value.endsWith("\\");
}

function stripTrailingSeparators(rawValue: string): string {
  return rawValue.replace(/[\r\n"]/g, "").replace(/[\\/]+$/, (m, offset, str) => {
    // Preserve drive root like `C:\` or POSIX `/`
    return offset === 0 || (offset === 2 && /^[A-Za-z]:/.test(str)) ? m[0]! : "";
  });
}

/** Returns a quote-free spelling of `rawPath` for a Windows `cmd.exe /c` command line, or null when there is none. */
export function windowsBareCommandPath(rawPath: string, opts: ShellQuoteOptions = {}): string | null {
  const normalized = stripTrailingSeparators(rawPath);
  if (isCmdBareSafe(normalized)) return normalized;
  const shortPath = opts.windowsShortPath ?? tryWindowsShortPath;
  const sepIdx = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  const base = sepIdx >= 0 ? normalized.slice(sepIdx + 1) : "";
  if (sepIdx > 0 && isCmdBareSafe(base)) {
    const shortDir = shortPath(normalized.slice(0, sepIdx));
    if (shortDir && isCmdBareSafe(shortDir)) return `${shortDir}\\${base}`;
  }
  const shortFull = shortPath(normalized);
  return shortFull && isCmdBareSafe(shortFull) ? shortFull : null;
}

export type HookCommandArg = string | { path: string };

export const AGY_FIXPACK_HOOK_LAUNCHER_MARKER = "AGY_FIXPACK_HOOK_LAUNCHER";

/** Writes a launcher that runs `script` with `args` exactly as if `node <script> <args...>` had been started. */
export function writeHookLauncher(launcherPath: string, script: string, args: string[]): void {
  const content = [
    `// ${AGY_FIXPACK_HOOK_LAUNCHER_MARKER} - generated by agy-fixpack install; rewritten on every install.`,
    'import { realpathSync } from "node:fs";',
    'import { pathToFileURL } from "node:url";',
    // node reports the symlink-resolved path in import.meta.url; argv[1] must match it for the hook's main check
    `let script = ${JSON.stringify(script)};`,
    "try { script = realpathSync(script); } catch {}",
    `process.argv = [process.argv[0], script, ...${JSON.stringify(args)}, ...process.argv.slice(2)];`,
    "await import(pathToFileURL(script).href);",
    "",
  ].join("\n");
  writeRawAtomic(launcherPath, content);
}

/**
 * Builds `node <script> <args...>` for a hook / statusLine command. POSIX paths are single-quoted; on Windows the
 * quote-free strategy described above is used. `launcherId` names the launcher directory under the state dir.
 */
export function buildNodeHookCommand(
  launcherId: string,
  script: string,
  args: HookCommandArg[],
  stateDir: string,
  opts: ShellQuoteOptions = {},
): string {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") {
    return ["node", quoteShellArg(script, opts), ...args.map((a) => (typeof a === "string" ? a : quoteShellArg(a.path, opts)))].join(" ");
  }
  const bare = [windowsBareCommandPath(script, opts), ...args.map((a) => (typeof a === "string" ? a : windowsBareCommandPath(a.path, opts)))];
  if (bare.every((b): b is string => b !== null)) return ["node", ...bare].join(" ");

  const rawArgs = args.map((a) => (typeof a === "string" ? a : stripTrailingSeparators(a.path)));
  try {
    const launcherPath = join(resolveAgyFixpackPluginDir(stateDir), "launchers", launcherId, basename(script));
    writeHookLauncher(launcherPath, script, rawArgs);
    const bareLauncher = windowsBareCommandPath(launcherPath, opts);
    if (bareLauncher) return `node ${bareLauncher}`;
  } catch {
    // fall back to the quoted form below
  }
  return ["node", quoteShellArg(script, opts), ...args.map((a) => (typeof a === "string" ? a : quoteShellArg(a.path, opts)))].join(" ");
}

function ensureDirForShortPath(dir: string, platform: NodeJS.Platform): void {
  if (platform !== "win32") return;
  try { mkdirSync(dir, { recursive: true }); } catch {}
}

function tryWindowsShortPath(absPath: string): string | null {
  if (process.platform !== "win32" || !existsSync(absPath)) return null;
  try {
    const res = spawnSync("cmd.exe", ["/c", `for %I in ("${absPath}") do @echo %~sI`], {
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const out = (res.stdout ?? "").trim();
    if (res.status === 0 && out && !/[\s"&|<>^()%!;,=']/.test(out) && !out.endsWith("\\") && existsSync(out)) {
      return out;
    }
  } catch {
    // 8.3 short paths may be disabled on some NTFS volumes
  }
  return null;
}

/**
 * Cross-platform shell argument quoting for hook command lines:
 * - Strips trailing path separators and embedded quotes/newlines.
 * - On Windows: a quote-free spelling when one exists (see the section comment above), else double quotes as the
 *   last resort. `%` is not doubled: on a `cmd.exe /c` command line (unlike in a .bat file) `%%` is not an escape.
 * - On POSIX: single-quotes with `'\''`.
 */
export function quoteShellArg(rawValue: string, opts: ShellQuoteOptions = {}): string {
  const normalized = stripTrailingSeparators(rawValue);
  if ((opts.platform ?? process.platform) === "win32") {
    const bare = windowsBareCommandPath(normalized, opts);
    if (bare) return bare;
    // Avoid trailing `\"` CRT escape bug for Windows drive roots like `C:\` -> `"C:\\"`
    const safeWin = normalized.endsWith("\\") ? `${normalized}\\` : normalized;
    return `"${safeWin}"`;
  }
  return `'${normalized.replace(/'/g, "'\\''")}'`;
}

export function installAgyFixpackHooks(opts: InstallHooksOptions = {}): HookInstallStatus {
  const home = opts.home ?? homedir();
  const hooksFilePath = agyHooksFilePath(home);
  const hooksDir = pluginHooksDir();
  if (!existsSync(hooksDir)) {
    throw new Error(`Hook scripts directory not found on disk: ${hooksDir}`);
  }
  const stateDir = opts.stateDir ?? getAgyFixpackState().stateDir;
  const bindingDir = agyBindingDir(stateDir);
  const config = readHooksJsonStrict(hooksFilePath);
  if (!Object.keys(config).some((k) => isManagedOrLegacyKey(k))) {
    snapshotOriginalFileOnce(hooksFilePath, stateDir, "hooks");
  }
  const quoteOpts: ShellQuoteOptions = { platform: opts.platform, windowsShortPath: opts.windowsShortPath };
  // 8.3 short names only exist for existing directories.
  ensureDirForShortPath(stateDir, opts.platform ?? process.platform);
  ensureDirForShortPath(bindingDir, opts.platform ?? process.platform);
  const nodeCmd = (launcherId: string, script: string, args: HookCommandArg[]) =>
    buildNodeHookCommand(launcherId, script, args, stateDir, quoteOpts);

  // Remove any existing agy-fixpack-* and legacy agy-next-* keys before writing enabled hooks; never touch user hooks
  for (const key of Object.keys(config)) {
    if (isManagedOrLegacyKey(key)) delete config[key];
  }

  if (opts.sessionStart !== false) {
    const script = join(hooksDir, "agy-session-start.mjs");
    const bindingHook = {
      type: "command" as const,
      command: nodeCmd("session-start", script, ["--binding-dir", { path: bindingDir }]),
      timeout: 5,
    };
    // agy resumes a conversation (`-r`, `-c`, `--conversation`) without SessionStart; PreInvocation runs before every
    // model call, so the binding is filled in on the first turn of a resumed session too.
    config["agy-fixpack-session-start"] = {
      SessionStart: [bindingHook],
      PreInvocation: [{ ...bindingHook }],
    };
  }

  if (opts.compactRestore === true) {
    const script = join(hooksDir, "agy-compact-restore.mjs");
    config["agy-fixpack-compact-restore"] = {
      PreInvocation: [
        {
          type: "command",
          command: nodeCmd("compact-restore", script, ["--state-dir", { path: stateDir }]),
          timeout: 5,
        },
      ],
    };
  }

  const hasAutoApprove = opts.moduleD === "smart-pretooluse-gate" || opts.moduleD === "herdr-skip-perms-blacklist";

  if (hasAutoApprove) {
    const script = join(hooksDir, "agy-auto-approve.mjs");
    const mode = opts.moduleD === "herdr-skip-perms-blacklist" ? "blacklist-only" : "smart";
    const judgeTimeoutSec = opts.llmJudgeEnabled
      ? Math.min(35, Math.max(12, Math.ceil((opts.llmJudgeTimeoutMs ?? 8000) / 1000) + 4))
      : 5;
    config["agy-fixpack-auto-approve"] = {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command: nodeCmd("auto-approve", script, ["--mode", mode, "--state-dir", { path: stateDir }]),
              timeout: judgeTimeoutSec,
            },
          ],
        },
      ],
    };
  }

  if (opts.moduleB === "builtin-output-cap") {
    const script = join(hooksDir, "agy-output-filter.mjs");
    const capBytes =
      typeof opts.outputCapBytes === "number" && Number.isFinite(opts.outputCapBytes) && opts.outputCapBytes >= 512
        ? Math.floor(opts.outputCapBytes)
        : 7900;
    // Empirically on agy 1.5.19: PreToolUse combines hooks by most-restrictive (deny > force_ask > ask > allow).
    // When auto-approve is active, emit `allow` so output-filter does not downgrade auto-approve's `allow` to `ask`
    // (auto-approve's `deny` short-circuits and `ask` still overrides `allow`). When auto-approve is OFF, emit `ask`
    // so installing the output filter alone never bypasses Antigravity's native permission prompts.
    const filterDecision = hasAutoApprove ? "allow" : "ask";
    config["agy-fixpack-output-filter"] = {
      PreToolUse: [
        {
          matcher: "run_command",
          hooks: [
            {
              type: "command",
              command: nodeCmd("output-filter-pre", script, [
                "--phase", "pre", "--default-decision", filterDecision, "--cap-bytes", String(capBytes),
                ...(opts.wrapBuildCommands === true ? ["--wrap-build-commands"] : []),
                "--state-dir", { path: stateDir },
              ]),
              timeout: 5,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command: nodeCmd("output-filter-post", script, ["--phase", "post", "--state-dir", { path: stateDir }]),
              timeout: 5,
            },
          ],
        },
      ],
    };
  }

  if (opts.stopGuard === true) {
    const script = join(hooksDir, "agy-stop-guard.mjs");
    config["agy-fixpack-stop-guard"] = {
      Stop: [
        {
          type: "command",
          command: nodeCmd("stop-guard", script, ["--state-dir", { path: stateDir }]),
          timeout: Math.min(615, Math.max(25, Math.floor(opts.stopGuardTimeoutSec ?? 110) + 15)),
        },
      ],
    };
  }

  writeHooksJson(hooksFilePath, config);
  return getHookInstallStatus(home);
}

/**
 * Removes ONLY `agy-fixpack-*` and legacy `agy-next-*` managed hook entries, never touching user-authored hooks.
 * Returns the exact list of keys actually deleted from `hooks.json`.
 */
export function uninstallAgyFixpackHooks(
  home: string = homedir(),
  stateDir?: string,
): { status: HookInstallStatus; removedKeys: string[] } {
  const hooksFilePath = agyHooksFilePath(home);
  if (!existsSync(hooksFilePath)) {
    return { status: getHookInstallStatus(home), removedKeys: [] };
  }
  const config = readHooksJsonStrict(hooksFilePath);
  const removedKeys: string[] = [];
  for (const key of Object.keys(config)) {
    if (isManagedOrLegacyKey(key)) {
      delete config[key];
      removedKeys.push(key);
    }
  }
  if (removedKeys.length > 0) {
    writeJsonWithByteExactRestore(hooksFilePath, config, stateDir, "hooks");
  }
  return { status: getHookInstallStatus(home), removedKeys: removedKeys.sort() };
}

export function isManagedStatusLineValue(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const cmd = (val as Record<string, unknown>).command;
  return typeof cmd === "string" && /agy-statusline\.mjs/i.test(cmd);
}

export function getCurrentStatusLineEntry(home: string = homedir()): {
  exists: boolean;
  managed: boolean;
  value: unknown;
} {
  const settingsFilePath = agySettingsFilePath(home);
  const settings = readJsonObjectFile(settingsFilePath);
  const sl = settings["statusLine"];
  if (sl === undefined || sl === null) {
    return { exists: false, managed: false, value: undefined };
  }
  return { exists: true, managed: isManagedStatusLineValue(sl), value: sl };
}

export function clearSettingsRawBackup(stateDir: string | undefined): void {
  const bp = rawBackupPath(stateDir, "settings");
  if (bp && existsSync(bp)) {
    try { rmSync(bp, { force: true }); } catch {}
  }
}

export function clearAllRawBackups(stateDir: string | undefined): void {
  for (const kind of ["hooks", "settings"] as const) {
    const bp = rawBackupPath(stateDir, kind);
    if (bp && existsSync(bp)) {
      try { rmSync(bp, { force: true }); } catch {}
    }
  }
}

/**
 * Inspects `~/.gemini/antigravity-cli/settings.json` for our managed `statusLine` block.
 * Never mutates `verbosity`, `showThinking`, or any other user settings key.
 */
export function getStatusLineInstallStatus(home: string = homedir()): StatusLineInstallStatus {
  const settingsFilePath = agySettingsFilePath(home);
  const settings = readHooksJsonLenient(settingsFilePath);
  const sl = settings["statusLine"];
  if (sl && typeof sl === "object" && !Array.isArray(sl)) {
    const obj = sl as Record<string, unknown>;
    const command = typeof obj.command === "string" ? obj.command : null;
    const enabled = obj.enabled !== false;
    const stackWithDefault = Boolean(obj.stack_with_default ?? obj.stackWithDefault ?? false);
    return {
      settingsFilePath,
      installed: enabled && isManagedStatusLineValue(obj),
      command,
      stackWithDefault,
    };
  }
  return {
    settingsFilePath,
    installed: false,
    command: null,
    stackWithDefault: false,
  };
}

// ---------------------------------------------------------------------------------------------
// Output-filter sandbox permission
//
// Real agy finding (2026-12-01, agy 1.5.20): when a PreToolUse hook rewrites a command via `overwrite`, agy runs the
// rewritten command OUTSIDE the terminal sandbox, which in Auto mode needs approval that a hook's `auto_approve`
// cannot grant (headless: auto-denied; TUI: prompts every time). A settings.json `permissions.allow` rule for the exact
// wrapper prefix lets the rewritten command run. The output-filter only rewrites commands the gate already
// classifies as L1-safe, so the rule never widens what can run unreviewed.
// ---------------------------------------------------------------------------------------------

const MANAGED_FILTER_RULE_RE = /^command\(node\s+['"]?(.*?[\\/]src[\\/]hooks[\\/]cli-filter\.mjs)['"]?\)$/;

// agy matches the rule per shell statement after word splitting and quote removal (verified against agy 1.5.20:
// `command(node /p/cli-filter.mjs)` and `command(node '/p/cli-filter.mjs')` both match `node '/p/cli-filter.mjs' ...`,
// while a compound command with any other statement does not). The script path is quoted exactly like
// buildFilteredCommandLine() in src/hooks/cli-filter.mjs quotes it, so the rule is also a literal text prefix of the
// wrapper. On Windows the path is always PowerShell single-quoted: an unquoted `C:\...` would lose its backslashes
// under POSIX-style word splitting, and a double-quoted one would expand `$` / backticks in PowerShell.
export function outputFilterPermissionRule(
  platform: NodeJS.Platform = process.platform,
  script: string = join(pluginHooksDir(), "cli-filter.mjs"),
): string {
  if (platform === "win32") return `command(node '${script.replace(/['‘’‚‛]/g, "$&$&")}')`;
  const quoted = /^[A-Za-z0-9_\/.,:@%+=-]+$/.test(script) ? script : `'${script.replace(/'/g, "'\\''")}'`;
  return `command(node ${quoted})`;
}

function permissionMarkerPath(stateDir: string | undefined): string | null {
  if (!stateDir) return null;
  return join(resolveAgyFixpackPluginDir(stateDir), "backups", "settings-permissions-created.json");
}

export function hasOutputFilterPermission(home: string = homedir()): boolean {
  try {
    const settings = readJsonObjectFile(agySettingsFilePath(home));
    const allow = (settings["permissions"] as Record<string, unknown> | undefined)?.["allow"];
    return Array.isArray(allow) && allow.includes(outputFilterPermissionRule());
  } catch {
    return false;
  }
}

/** Idempotently adds (enabled) or removes (disabled) the managed cli-filter allow rule in settings.json. */
export function syncOutputFilterPermission(opts: { home?: string; stateDir?: string; enabled: boolean }): { changed: boolean } {
  const home = opts.home ?? homedir();
  const settingsFilePath = agySettingsFilePath(home);
  if (!opts.enabled && !existsSync(settingsFilePath)) return { changed: false };
  const settings = readHooksJsonStrict(settingsFilePath);
  const permsRaw = settings["permissions"];
  if (permsRaw !== undefined && (typeof permsRaw !== "object" || permsRaw === null || Array.isArray(permsRaw))) {
    throw new Error(`Refusing to modify ${settingsFilePath}: "permissions" must be a JSON object.`);
  }
  const hadPermissions = permsRaw !== undefined;
  const perms = (permsRaw ?? {}) as Record<string, unknown>;
  const allowRaw = perms["allow"];
  if (allowRaw !== undefined && !Array.isArray(allowRaw)) {
    throw new Error(`Refusing to modify ${settingsFilePath}: "permissions.allow" must be an array.`);
  }
  const hadAllow = allowRaw !== undefined;
  const before = Array.isArray(allowRaw) ? [...allowRaw] : [];
  const kept = before.filter((r) => !(typeof r === "string" && MANAGED_FILTER_RULE_RE.test(r)));
  const rule = outputFilterPermissionRule();
  const next = opts.enabled ? [...kept, rule] : kept;
  if (JSON.stringify(next) === JSON.stringify(before) && (opts.enabled ? hadAllow : true)) return { changed: false };

  const marker = permissionMarkerPath(opts.stateDir);
  if (opts.enabled) {
    snapshotOriginalFileOnce(settingsFilePath, opts.stateDir, "settings");
    if (marker && !existsSync(marker)) {
      try { writeRawAtomic(marker, JSON.stringify({ createdPermissions: !hadPermissions, createdAllow: !hadAllow }) + "\n"); } catch {}
    }
    perms["allow"] = next;
    settings["permissions"] = perms;
  } else {
    let created = { createdPermissions: false, createdAllow: false };
    if (marker && existsSync(marker)) {
      try { created = { ...created, ...JSON.parse(readFileSync(marker, "utf8")) }; } catch {}
      try { rmSync(marker, { force: true }); } catch {}
    }
    if (next.length === 0 && created.createdAllow) delete perms["allow"];
    else perms["allow"] = next;
    if (Object.keys(perms).length === 0 && created.createdPermissions) delete settings["permissions"];
    else settings["permissions"] = perms;
    // The pre-install backup is shared with the managed statusLine. Once that is gone too, this is the last managed
    // piece: consume the backup (byte-exact / EOL-preserving restore) instead of leaking it.
    if (!isManagedStatusLineValue(settings["statusLine"])) {
      writeJsonWithByteExactRestore(settingsFilePath, settings, opts.stateDir, "settings");
      return { changed: true };
    }
  }
  writeHooksJson(settingsFilePath, settings);
  return { changed: true };
}

/**
 * Installs our managed `statusLine` entry into `~/.gemini/antigravity-cli/settings.json`.
 * Preserves ALL other keys untouched (never modifies `verbosity`, `showThinking`, etc.)
 * and returns any pre-existing user `statusLine` block so uninstall can restore it verbatim.
 */
export function installAgyFixpackStatusLine(opts: {
  home?: string;
  stateDir?: string;
  stackWithDefault?: boolean;
  platform?: NodeJS.Platform;
  windowsShortPath?: (absPath: string) => string | null;
} = {}): { status: StatusLineInstallStatus; hadPrevious: boolean; previousValue?: unknown } {
  const home = opts.home ?? homedir();
  const settingsFilePath = agySettingsFilePath(home);
  const hooksDir = pluginHooksDir();
  const script = join(hooksDir, "agy-statusline.mjs");
  if (!existsSync(script)) {
    throw new Error(`StatusLine script not found on disk: ${script}`);
  }
  const stateDir = opts.stateDir ?? getAgyFixpackState().stateDir;
  const settings = readHooksJsonStrict(settingsFilePath);
  const quoteOpts: ShellQuoteOptions = { platform: opts.platform, windowsShortPath: opts.windowsShortPath };
  // 8.3 short names only exist for existing directories.
  ensureDirForShortPath(stateDir, opts.platform ?? process.platform);

  const existing = settings["statusLine"];
  const hadPrevious = existing !== undefined && !isManagedStatusLineValue(existing);
  const previousValue = hadPrevious ? structuredClone(existing) : undefined;
  if (!isManagedStatusLineValue(existing)) {
    snapshotOriginalFileOnce(settingsFilePath, stateDir, "settings");
  }
  const stackWithDefault = Boolean(opts.stackWithDefault ?? false);

  const statusLineValue = {
    type: "command",
    command: buildNodeHookCommand("statusline", script, ["--state-dir", { path: stateDir }], stateDir, quoteOpts),
    padding: 0,
    enabled: true,
    stack_with_default: stackWithDefault,
  };
  let out: HooksFileMap = settings;
  if (!("statusLine" in settings) && "permissions" in settings) {
    // Keep a stable key order (statusLine before our managed permissions) so a statusline uninstall/install
    // cycle is byte-identical.
    out = {};
    for (const [k, v] of Object.entries(settings)) {
      if (k === "permissions") out["statusLine"] = statusLineValue;
      out[k] = v;
    }
  } else {
    settings["statusLine"] = statusLineValue;
  }

  writeHooksJson(settingsFilePath, out);
  return {
    status: getStatusLineInstallStatus(home),
    hadPrevious,
    previousValue,
  };
}

/**
 * Restores a backed-up user `statusLine` block or removes our managed `statusLine` entry
 * from `~/.gemini/antigravity-cli/settings.json`. Never touches other keys or non-managed user statusLines.
 */
export function uninstallAgyFixpackStatusLine(opts: {
  home?: string;
  stateDir?: string;
  hadPrevious?: boolean;
  previousValue?: unknown;
} = {}): { status: StatusLineInstallStatus; restored: boolean; removed: boolean } {
  const home = opts.home ?? homedir();
  const settingsFilePath = agySettingsFilePath(home);
  if (!existsSync(settingsFilePath)) {
    return { status: getStatusLineInstallStatus(home), restored: false, removed: false };
  }
  const settings = readHooksJsonStrict(settingsFilePath);

  // Never overwrite or remove a statusLine that is no longer managed by agy-fixpack
  // (e.g. if the user replaced it with their own custom statusLine after installation).
  if (!isManagedStatusLineValue(settings["statusLine"])) {
    return { status: getStatusLineInstallStatus(home), restored: false, removed: false };
  }

  // The pre-install backup is shared with the output-filter allow rule: while that rule is still managed,
  // keep the backup for the final restore instead of consuming it here.
  const keepBackup = hasOutputFilterPermission(home);
  const write = (data: HooksFileMap) =>
    keepBackup ? writeHooksJson(settingsFilePath, data) : writeJsonWithByteExactRestore(settingsFilePath, data, opts.stateDir, "settings");
  if (opts.hadPrevious && opts.previousValue !== undefined) {
    settings["statusLine"] = opts.previousValue;
    write(settings);
    return { status: getStatusLineInstallStatus(home), restored: true, removed: false };
  }

  delete settings["statusLine"];
  write(settings);
  return { status: getStatusLineInstallStatus(home), restored: false, removed: true };
}
