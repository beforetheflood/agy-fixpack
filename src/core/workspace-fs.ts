import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { FsGitChange, FsSearchFileGroup, FsSearchMatch, FsTreeEntry } from "../shared/types.ts";

const IGNORED_DIRS = new Set([".git", "node_modules", ".next", "dist", "dist-shell", ".turbo", ".cache", "__pycache__"]);
const CACHE_TTL_MS = 2_500;

const filesIndexCache = new Map<string, { at: number; files: string[] }>();
const gitStatusCache = new Map<string, { at: number; map: Map<string, string> }>();

function isPathInsideRoot(realRoot: string, target: string): boolean {
  const rel = process.platform === "win32"
    ? relative(realRoot.toLowerCase(), target.toLowerCase())
    : relative(realRoot, target);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel)) return false;
  return true;
}

const MAX_SYMLINK_HOPS = 32;

/**
 * Resolves `target` to its real location: walks up to the nearest entry that exists on disk (lstat, so a dangling
 * symlink counts as existing), resolves it, and re-appends the non-existent tail. A dangling symlink is followed to
 * where it points, so creating a file through it is judged by the link target, not by the link's own location.
 */
function resolveThroughSymlinks(target: string, hops: number): string {
  let probe = target;
  const tailSegments: string[] = [];
  for (;;) {
    let isLink = false;
    let exists = true;
    try {
      isLink = lstatSync(probe).isSymbolicLink();
    } catch {
      exists = false;
    }
    if (exists) {
      let real: string | null = null;
      try {
        real = realpathSync(probe);
      } catch {
        if (!isLink) throw new Error("Path traversal outside workspace root is forbidden.");
      }
      if (real === null) {
        if (hops >= MAX_SYMLINK_HOPS) throw new Error("Path traversal outside workspace root is forbidden.");
        real = resolveThroughSymlinks(resolve(dirname(probe), readlinkSync(probe)), hops + 1);
      }
      return tailSegments.length > 0 ? join(real, ...tailSegments) : real;
    }
    const parent = dirname(probe);
    if (parent === probe) return tailSegments.length > 0 ? join(probe, ...tailSegments) : probe;
    tailSegments.unshift(probe.slice(parent.length).replace(/^[\\/]+/, ""));
    probe = parent;
  }
}

/**
 * Ensures `subPath` resolves strictly inside `workspaceRoot`.
 * - Rejects null bytes, absolute paths, Windows UNC prefixes (`\\` / `//`), and drive letters BEFORE touching disk.
 * - Walks up to nearest existing ancestor and checks `realpathSync()` so non-existent children under symlinks cannot escape.
 * - Handles drive roots (`C:\`, `/`) cleanly via `path.relative`.
 */
export function resolveSafePath(workspaceRoot: string, subPath = ""): string {
  if (subPath.includes("\0")) {
    throw new Error("Invalid path: null byte forbidden.");
  }
  if (subPath && (isAbsolute(subPath) || /^[\\/]{2}/.test(subPath) || /^[A-Za-z]:/.test(subPath))) {
    throw new Error("Path traversal outside workspace root is forbidden.");
  }

  const realRoot = realpathSync(resolve(workspaceRoot));
  if (!subPath) return realRoot;

  const candidate = resolve(realRoot, subPath);
  if (!isPathInsideRoot(realRoot, candidate)) {
    throw new Error("Path traversal outside workspace root is forbidden.");
  }

  const finalResolved = resolveThroughSymlinks(candidate, 0);
  if (!isPathInsideRoot(realRoot, finalResolved)) {
    throw new Error("Path traversal outside workspace root is forbidden.");
  }
  return finalResolved;
}

function toPosixRel(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join("/");
}

function mapGitCodeToStatus(code: string): FsGitChange["status"] {
  if (code.includes("?")) return "untracked";
  if (code.includes("U")) return "unmerged";
  if (code.includes("R")) return "renamed";
  if (code.includes("C")) return "copied";
  if (code.includes("D")) return "deleted";
  if (code.includes("A")) return "added";
  if (code.includes("T")) return "type_changed";
  return "modified";
}

function rebaseGitPathToRoot(gitTopLevel: string, realRoot: string, gitRelPosix: string): string | null {
  const abs = resolve(gitTopLevel, gitRelPosix);
  if (!isPathInsideRoot(realRoot, abs)) return null;
  return toPosixRel(realRoot, abs);
}

function parseGitPorcelain(
  stdout: string,
  gitTopLevel: string,
  realRoot: string,
): { statusMap: Map<string, string>; changes: FsGitChange[] } {
  const statusMap = new Map<string, string>();
  const changes: FsGitChange[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const x = line[0]!;
    const y = line[1]!;
    const xy = `${x}${y}`;
    const rawPath = line.slice(3);
    let oldRel: string | null = null;
    let rawRel = rawPath;
    if (rawPath.includes(" -> ")) {
      const [from, to] = rawPath.split(" -> ");
      oldRel = (from ?? "").replace(/^"|"$/g, "").replace(/\\/g, "/");
      rawRel = (to ?? "");
    }
    rawRel = rawRel.replace(/^"|"$/g, "").replace(/\\/g, "/");
    const rel = rebaseGitPathToRoot(gitTopLevel, realRoot, rawRel);
    if (!rel) continue;
    const rebasedOld = oldRel ? rebaseGitPathToRoot(gitTopLevel, realRoot, oldRel) : null;

    const badge = xy === "??" ? "?" : (y !== " " ? y : x);
    statusMap.set(rel, badge);
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const dirKey = parts.slice(0, i).join("/");
      if (!statusMap.has(dirKey)) statusMap.set(dirKey, "M");
    }

    if (xy === "??") {
      changes.push({
        path: join(realRoot, rel),
        relativePath: rel,
        status: "untracked",
        code: "?",
        oldPath: null,
        staged: false,
      });
      continue;
    }

    if (x !== " ") {
      changes.push({
        path: join(realRoot, rel),
        relativePath: rel,
        status: mapGitCodeToStatus(x),
        code: x,
        oldPath: rebasedOld,
        staged: true,
      });
    }
    if (y !== " ") {
      changes.push({
        path: join(realRoot, rel),
        relativePath: rel,
        status: mapGitCodeToStatus(y),
        code: y,
        oldPath: null,
        staged: false,
      });
    }
  }

  return { statusMap, changes };
}

async function spawnTextAsync(
  cmd: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; exitCode: number }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "ignore", windowsHide: true });
  const timer = setTimeout(() => { try { proc.kill(); } catch {} }, timeoutMs);
  try {
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { stdout, exitCode };
  } finally {
    clearTimeout(timer);
  }
}

function findGitTopLevel(realRoot: string): string | null {
  let dir = realRoot;
  while (true) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function readGitPorcelainAsync(realRoot: string): Promise<{ statusMap: Map<string, string>; changes: FsGitChange[] }> {
  try {
    const gitTop = findGitTopLevel(realRoot);
    if (!gitTop) return { statusMap: new Map(), changes: [] };
    const stRes = await spawnTextAsync(["git", "-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall"], realRoot, 8_000);
    if (stRes.exitCode !== 0) return { statusMap: new Map(), changes: [] };
    return parseGitPorcelain(stRes.stdout, gitTop, realRoot);
  } catch {
    return { statusMap: new Map(), changes: [] };
  }
}

function readGitPorcelainSync(realRoot: string): { statusMap: Map<string, string>; changes: FsGitChange[] } {
  try {
    const gitTop = findGitTopLevel(realRoot);
    if (!gitTop) return { statusMap: new Map(), changes: [] };
    const stOut = execFileSync("git", ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall"], {
      cwd: realRoot,
      encoding: "utf8",
      windowsHide: true,
      timeout: 8_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseGitPorcelain(stOut, gitTop, realRoot);
  } catch {
    return { statusMap: new Map(), changes: [] };
  }
}

export function readGitStatusMap(workspaceRoot: string): Map<string, string> {
  const realRoot = realpathSync(resolve(workspaceRoot));
  return readGitPorcelainSync(realRoot).statusMap;
}

export function listGitChanges(workspaceRoot: string): FsGitChange[] {
  const realRoot = realpathSync(resolve(workspaceRoot));
  return readGitPorcelainSync(realRoot).changes;
}

export async function listGitChangesAsync(workspaceRoot: string): Promise<FsGitChange[]> {
  const realRoot = realpathSync(resolve(workspaceRoot));
  return (await readGitPorcelainAsync(realRoot)).changes;
}

function buildTreeEntries(
  realRoot: string,
  dir: string,
  entries: Array<{ name: string; isDirectory: () => boolean; isSymbolicLink: () => boolean }>,
  gitMap: Map<string, string>,
): FsTreeEntry[] {
  const results: FsTreeEntry[] = [];
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const abs = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let size: number | null = null;

    if (entry.isSymbolicLink()) {
      try {
        const target = realpathSync(abs);
        if (!isPathInsideRoot(realRoot, target)) continue;
        const st = statSync(target);
        isDir = st.isDirectory();
        size = isDir ? null : st.size;
      } catch {
        continue;
      }
    } else if (!isDir) {
      try { size = lstatSync(abs).size; } catch { size = null; }
    }

    const rel = toPosixRel(realRoot, abs);
    results.push({
      name: entry.name,
      path: abs,
      relativePath: rel,
      kind: isDir ? "dir" : "file",
      size,
      gitStatus: gitMap.get(rel) ?? null,
    });
  }

  return results.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

export function listWorkspaceTree(workspaceRoot: string, subPath = ""): FsTreeEntry[] {
  const realRoot = realpathSync(resolve(workspaceRoot));
  const dir = resolveSafePath(realRoot, subPath);
  const gitMap = readGitPorcelainSync(realRoot).statusMap;
  const entries = readdirSync(dir, { withFileTypes: true });
  return buildTreeEntries(realRoot, dir, entries, gitMap);
}

/** Git status map, cached for CACHE_TTL_MS from when it was read (a cache hit does not extend its lifetime). */
async function cachedGitStatusMap(realRoot: string, now: number): Promise<Map<string, string>> {
  const cached = gitStatusCache.get(realRoot);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.map;
  const map = (await readGitPorcelainAsync(realRoot)).statusMap;
  gitStatusCache.set(realRoot, { at: now, map });
  return map;
}

export async function listWorkspaceTreeAsync(workspaceRoot: string, subPath = ""): Promise<FsTreeEntry[]> {
  const realRoot = realpathSync(resolve(workspaceRoot));
  const dir = resolveSafePath(realRoot, subPath);
  const gitMap = await cachedGitStatusMap(realRoot, Date.now());
  const entries = await readdir(dir, { withFileTypes: true });
  return buildTreeEntries(realRoot, dir, entries, gitMap);
}

function fuzzyScore(candidate: string, query: string): number {
  if (!query) return 1;
  const target = candidate.toLowerCase();
  const q = query.toLowerCase();
  const exactIdx = target.indexOf(q);
  if (exactIdx >= 0) {
    const baseName = target.split("/").pop() ?? target;
    const inBase = baseName.includes(q) ? 500 : 200;
    return inBase - exactIdx - target.length * 0.1;
  }
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let i = 0; i < target.length && qi < q.length; i += 1) {
    if (target[i] === q[qi]) {
      qi += 1;
      streak += 1;
      score += 10 + streak * 4;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score - target.length * 0.05 : -1;
}

function listAllFilesFallback(root: string, limit = 5000): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (out.length >= limit) return;
    let items;
    try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      if (out.length >= limit) return;
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        if (IGNORED_DIRS.has(item.name)) continue;
        walk(join(dir, item.name));
      } else if (item.isFile()) {
        out.push(toPosixRel(root, join(dir, item.name)));
      }
    }
  };
  walk(root);
  return out;
}

function rankFiles(
  realRoot: string,
  files: string[],
  gitMap: Map<string, string>,
  query: string,
  limit: number,
): Array<{ path: string; relativePath: string; gitStatus: string | null }> {
  const trimmed = query.trim();
  return files
    .map((rel) => ({ rel, score: fuzzyScore(rel, trimmed) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel))
    .slice(0, limit)
    .map(({ rel }) => ({
      path: join(realRoot, rel),
      relativePath: rel,
      gitStatus: gitMap.get(rel) ?? null,
    }));
}

export function fuzzySearchWorkspaceFiles(
  workspaceRoot: string,
  query = "",
  limit = 60,
): Array<{ path: string; relativePath: string; gitStatus: string | null }> {
  const realRoot = realpathSync(resolve(workspaceRoot));
  let files: string[] | null = null;

  try {
    const out = execFileSync("rg", ["--files", "--hidden", "--glob", "!.git/**", "--glob", "!node_modules/**", "."], {
      cwd: realRoot,
      encoding: "utf8",
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    files = out.split(/\r?\n/).map((s) => s.trim().replace(/^\.[\\/]/, "").replace(/\\/g, "/")).filter(Boolean);
  } catch (err: unknown) {
    const partial = (err as { stdout?: string } | null)?.stdout;
    if (typeof partial === "string" && partial.trim().length > 0) {
      files = partial.split(/\r?\n/).map((s) => s.trim().replace(/^\.[\\/]/, "").replace(/\\/g, "/")).filter(Boolean);
    } else {
      files = listAllFilesFallback(realRoot);
    }
  }

  const gitMap = readGitPorcelainSync(realRoot).statusMap;
  return rankFiles(realRoot, files, gitMap, query, limit);
}

export async function fuzzySearchWorkspaceFilesAsync(
  workspaceRoot: string,
  query = "",
  limit = 60,
): Promise<Array<{ path: string; relativePath: string; gitStatus: string | null }>> {
  const realRoot = realpathSync(resolve(workspaceRoot));
  const now = Date.now();
  const cachedFiles = filesIndexCache.get(realRoot);
  let files: string[];

  if (cachedFiles && now - cachedFiles.at < CACHE_TTL_MS) {
    files = cachedFiles.files;
  } else {
    const rgRes = await spawnTextAsync(
      ["rg", "--files", "--hidden", "--glob", "!.git/**", "--glob", "!node_modules/**", "."],
      realRoot,
      5_000,
    ).catch(() => ({ stdout: "", exitCode: -1 }));

    if (rgRes.stdout.trim().length > 0) {
      files = rgRes.stdout.split(/\r?\n/).map((s) => s.trim().replace(/^\.[\\/]/, "").replace(/\\/g, "/")).filter(Boolean);
    } else {
      files = listAllFilesFallback(realRoot);
    }
    filesIndexCache.set(realRoot, { at: now, files });
  }

  const gitMap = await cachedGitStatusMap(realRoot, now);

  return rankFiles(realRoot, files, gitMap, query, limit);
}

function byteOffsetToUtf16Column(lineText: string, byteOffset: number): number {
  const buf = Buffer.from(lineText, "utf8");
  return buf.subarray(0, Math.max(0, Math.min(byteOffset, buf.length))).toString("utf8").length + 1;
}

function parseRgJsonLines(stdout: string, realRoot: string, maxMatches: number): FsSearchFileGroup[] {
  const byFile = new Map<string, FsSearchMatch[]>();
  let total = 0;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim() || total >= maxMatches) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event["type"] !== "match") continue;
    const data = event["data"] as {
      path?: { text?: string };
      line_number?: number;
      lines?: { text?: string };
      submatches?: Array<{ start?: number }>;
    } | undefined;
    const rawRel = data?.path?.text?.replace(/^\.[\\/]/, "").replace(/\\/g, "/");
    if (!rawRel || typeof data?.line_number !== "number") continue;
    const lineText = (data.lines?.text ?? "").replace(/\r?\n$/, "");
    const byteStart = data.submatches?.[0]?.start ?? 0;
    const match: FsSearchMatch = {
      path: join(realRoot, rawRel),
      relativePath: rawRel,
      line: data.line_number,
      column: byteOffsetToUtf16Column(lineText, byteStart),
      text: lineText.slice(0, 300),
    };
    const list = byFile.get(rawRel) ?? [];
    list.push(match);
    byFile.set(rawRel, list);
    total += 1;
  }

  return [...byFile.entries()].map(([relativePath, matches]) => ({
    path: join(realRoot, relativePath),
    relativePath,
    matches,
  }));
}

function searchFallbackText(
  realRoot: string,
  trimmed: string,
  maxMatches: number,
  caseSensitive: boolean,
): FsSearchFileGroup[] {
  const byFile = new Map<string, FsSearchMatch[]>();
  const candidates = listAllFilesFallback(realRoot, 1000);
  const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
  let total = 0;

  for (const rel of candidates) {
    if (total >= maxMatches) break;
    const abs = join(realRoot, rel);
    try {
      const st = statSync(abs);
      if (st.size > 512 * 1024) continue;
      const buf = readFileSync(abs);
      if (buf.includes(0)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let idx = 0; idx < lines.length && total < maxMatches; idx += 1) {
        const lineText = lines[idx]!;
        const hay = caseSensitive ? lineText : lineText.toLowerCase();
        const col = hay.indexOf(needle);
        if (col < 0) continue;
        const list = byFile.get(rel) ?? [];
        list.push({
          path: abs,
          relativePath: rel,
          line: idx + 1,
          column: col + 1,
          text: lineText.slice(0, 300),
        });
        byFile.set(rel, list);
        total += 1;
      }
    } catch {
      continue;
    }
  }

  return [...byFile.entries()].map(([relativePath, matches]) => ({
    path: join(realRoot, relativePath),
    relativePath,
    matches,
  }));
}

export function searchWorkspaceContent(
  workspaceRoot: string,
  query: string,
  options?: { maxMatches?: number; caseSensitive?: boolean },
): FsSearchFileGroup[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const realRoot = realpathSync(resolve(workspaceRoot));
  const maxMatches = options?.maxMatches ?? 200;
  const caseSensitive = options?.caseSensitive === true;

  try {
    const args = [
      "--json",
      "--line-number",
      "--column",
      "--max-count",
      "20",
      "--glob",
      "!.git/**",
      "--glob",
      "!node_modules/**",
      caseSensitive ? "--case-sensitive" : "--ignore-case",
      "--fixed-strings",
      "--",
      trimmed,
      ".",
    ];
    let stdout = "";
    try {
      stdout = execFileSync("rg", args, {
        cwd: realRoot,
        encoding: "utf8",
        windowsHide: true,
        timeout: 8_000,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (err: unknown) {
      const e = err as { status?: number; stdout?: string };
      if (e.status === 1) return [];
      if (typeof e.stdout === "string" && e.stdout.length > 0) stdout = e.stdout;
      else throw err;
    }
    return parseRgJsonLines(stdout, realRoot, maxMatches);
  } catch {
    return searchFallbackText(realRoot, trimmed, maxMatches, caseSensitive);
  }
}

export async function searchWorkspaceContentAsync(
  workspaceRoot: string,
  query: string,
  options?: { maxMatches?: number; caseSensitive?: boolean },
): Promise<FsSearchFileGroup[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const realRoot = realpathSync(resolve(workspaceRoot));
  const maxMatches = options?.maxMatches ?? 200;
  const caseSensitive = options?.caseSensitive === true;

  const args = [
    "rg",
    "--json",
    "--line-number",
    "--column",
    "--max-count",
    "20",
    "--glob",
    "!.git/**",
    "--glob",
    "!node_modules/**",
    caseSensitive ? "--case-sensitive" : "--ignore-case",
    "--fixed-strings",
    "--",
    trimmed,
    ".",
  ];

  try {
    const proc = Bun.spawn(args, { cwd: realRoot, stdout: "pipe", stderr: "ignore", windowsHide: true });
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 8_000);
    const collected: string[] = [];
    let matchCount = 0;
    let carry = "";

    try {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      while (matchCount < maxMatches) {
        const { value, done } = await reader.read();
        if (done) break;
        carry += decoder.decode(value, { stream: true });
        let nl = carry.indexOf("\n");
        while (nl >= 0) {
          const line = carry.slice(0, nl);
          carry = carry.slice(nl + 1);
          if (line.includes('"type":"match"')) {
            collected.push(line);
            matchCount += 1;
            if (matchCount >= maxMatches) {
              try { proc.kill(); } catch {}
              break;
            }
          }
          nl = carry.indexOf("\n");
        }
      }
      if (carry.includes('"type":"match"') && matchCount < maxMatches) {
        collected.push(carry);
      }
      try { reader.releaseLock(); } catch {}
      await proc.exited.catch(() => 0);
    } finally {
      clearTimeout(timer);
    }

    return parseRgJsonLines(collected.join("\n"), realRoot, maxMatches);
  } catch {
    return searchFallbackText(realRoot, trimmed, maxMatches, caseSensitive);
  }
}
