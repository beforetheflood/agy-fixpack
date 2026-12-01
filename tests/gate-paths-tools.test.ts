// Regression tests for path normalisation (paths.mjs), non-shell tool classification (tools.mjs) and the
// workspace-fs boundary check. Windows rules are exercised through the platform option.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error zero-dep ESM hook module
import { classifyPreToolUse } from "../src/hooks/agy-auto-approve.mjs";
import { execFileSync } from "node:child_process";
import { listWorkspaceTreeAsync, resolveSafePath } from "../src/core/workspace-fs.ts";

const W = { platform: "win32", home: "C:\\Users\\u", rules: { allow: [], exclude: [] }, env: { TEMP: "C:\\Users\\u\\AppData\\Local\\Temp" } };
const M = { platform: "darwin", home: "/Users/u", rules: { allow: [], exclude: [] } };
const L = { platform: "linux", home: "/home/u", rules: { allow: [], exclude: [] } };
const CONV = "11111111-2222-3333-4444-555555555555";

const winTool = (name: string, args: Record<string, unknown>) =>
  classifyPreToolUse({ toolCall: { name, args }, cwd: "D:\\ws", workspacePaths: ["D:\\ws"], conversationId: CONV }, W);
const winCmd = (cmd: string) =>
  classifyPreToolUse({ toolCall: { name: "run_command", args: { CommandLine: cmd } }, cwd: "D:\\ws", workspacePaths: ["D:\\ws"] }, W);
const linTool = (name: string, args: Record<string, unknown>) =>
  classifyPreToolUse({ toolCall: { name, args }, cwd: "/home/u/repo", workspacePaths: ["/home/u/repo"], conversationId: CONV }, L);

/**
 * File symlinks on Windows need admin rights or Developer Mode; without them symlinkSync throws EPERM.
 * Those cases are then skipped (they run on Linux, macOS and privileged Windows).
 */
function trySymlink(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, "file");
    return true;
  } catch (err) {
    if (process.platform === "win32" && (err as { code?: string }).code === "EPERM") {
      console.warn(`[skip] cannot create file symlinks without privilege: ${path}`);
      return false;
    }
    throw err;
  }
}

describe("Windows path normalisation in the gate", () => {
  it("strips NTFS alternate data stream suffixes before classifying", () => {
    expect(winTool("read_file", { Path: "D:\\ws\\.env::$DATA" }).verdict).toBe("grey");
    expect(winTool("read_file", { Path: "D:\\ws\\.env:secret" }).verdict).toBe("grey");
    expect(winTool("read_file", { Path: "C:\\Users\\u\\.netrc::$DATA" }).verdict).toBe("deny");
    expect(winTool("read_file", { Path: "C:\\Users\\u\\.ssh::$INDEX_ALLOCATION\\id_rsa" }).verdict).toBe("deny");
    expect(winTool("write_file", { Path: "D:\\ws\\AGENTS.md::$DATA", Content: "x" }).verdict).toBe("grey");
    expect(winTool("write_file", { Path: "D:\\ws\\.git::$INDEX_ALLOCATION\\hooks\\pre-commit", Content: "x" }).verdict).toBe("grey");
    // ordinary paths still work
    expect(winTool("read_file", { Path: "D:\\ws\\src\\a.ts" }).verdict).toBe("approve");
    expect(winTool("write_file", { Path: "D:\\ws\\src\\a.ts", Content: "x" }).verdict).toBe("approve");
  });

  it("does not turn a trailing `..` into the directory itself", () => {
    expect(winTool("write_file", { Path: "D:\\ws\\..", Content: "x" }).verdict).toBe("grey");
    expect(winTool("write_file", { Path: "D:\\ws\\src\\..\\..\\x.txt", Content: "x" }).verdict).toBe("grey");
  });

  it("strips trailing dots and spaces from every segment, not just the last one", () => {
    expect(winTool("write_file", { Path: "D:\\ws\\.github\\workflows.\\ci.yml", Content: "x" }).verdict).toBe("grey");
    expect(winTool("write_file", { Path: "D:\\ws\\.git \\hooks\\pre-commit", Content: "x" }).verdict).toBe("grey");
    expect(winTool("read_file", { Path: "D:\\ws\\.env." }).verdict).toBe("grey");
    expect(winTool("read_file", { Path: "C:\\Users\\u\\.aws.\\credentials" }).verdict).toBe("deny");
  });

  it("treats segments made only of dots/spaces (other than . and ..) as ambiguous", () => {
    expect(winTool("write_file", { Path: "D:\\ws\\...\\x.txt", Content: "x" }).verdict).toBe("grey");
    expect(winTool("write_file", { Path: "D:\\ws\\.. \\x.txt", Content: "x" }).verdict).toBe("grey");
    expect(winTool("read_file", { Path: "D:\\ws\\src\\. .\\x.txt" }).verdict).toBe("grey");
  });

  it("expands the braced ${env:USERPROFILE} form", () => {
    expect(winCmd("Get-Content ${env:USERPROFILE}\\.aws\\credentials").verdict).toBe("deny");
    expect(winCmd("Get-Content ${env:USERPROFILE}\\.kube\\config").verdict).toBe("deny");
    expect(winCmd("Get-Content ${env:HOME}\\.ssh\\id_ed25519").verdict).toBe("deny");
    expect(winTool("read_file", { Path: "${env:USERPROFILE}\\.aws\\credentials" }).verdict).toBe("deny");
    expect(winCmd("Get-Content ${env:USERPROFILE}\\notes.txt").verdict).toBe("approve");
  });

  it("matches .system_generated case-insensitively in the own artifact directory", () => {
    const art = (o: typeof W | typeof M, path: string, dir: string) => classifyPreToolUse(
      { toolCall: { name: "write_file", args: { Path: path, Content: "x" } }, cwd: o === W ? "D:\\ws" : "/Users/u/repo", workspacePaths: [o === W ? "D:\\ws" : "/Users/u/repo"], conversationId: CONV, artifactDirectoryPath: dir },
      o,
    ).verdict;
    const wDir = `C:\\Users\\u\\.gemini\\antigravity-cli\\brain\\${CONV}`;
    const mDir = `/Users/u/.gemini/antigravity-cli/brain/${CONV}`;
    expect(art(W, `${wDir}\\.SYSTEM_GENERATED\\logs\\transcript.jsonl`, wDir)).toBe("grey");
    expect(art(M, `${mDir}/.System_Generated/logs/transcript.jsonl`, mDir)).toBe("grey");
    expect(art(W, `${wDir}\\plan.md`, wDir)).toBe("approve");
  });
});

describe("non-shell tool classification", () => {
  it("open_browser_url / read_url_content with file:// URLs are path reads, not blind approvals", () => {
    expect(winTool("open_browser_url", { Url: "file:///C:/Users/u/.ssh/id_rsa" }).verdict).toBe("deny");
    expect(linTool("open_browser_url", { Url: "file:///home/u/.ssh/id_rsa" }).verdict).toBe("deny");
    expect(linTool("read_url_content", { Url: "file:///home/u/repo/.env" }).verdict).toBe("grey");
    expect(linTool("open_browser_url", { Url: "file:///home/u/repo/index.html" }).verdict).toBe("approve");
    expect(linTool("open_browser_url", { Url: "javascript:alert(1)" }).verdict).toBe("grey");
    expect(linTool("open_browser_url", { Url: "http://localhost:3000/" }).verdict).toBe("approve");
    expect(linTool("read_url_content", { Url: "https://docs.python.org" }).verdict).toBe("approve");
  });

  it("file:// URLs with a host keep the UNC host", () => {
    expect(winTool("view_file", { AbsolutePath: "file://server/share/x.txt" }).verdict).toBe("grey");
    expect(linTool("open_browser_url", { Url: "file://server/share/x.txt" }).verdict).toBe("grey");
    expect(linTool("view_file", { AbsolutePath: "file://localhost/home/u/repo/a.ts" }).verdict).toBe("approve");
  });

  it("blocks cloud metadata endpoints in alternative spellings", () => {
    for (const url of [
      "http://metadata.google.internal./computeMetadata/v1/",
      "http://METADATA.GOOGLE.INTERNAL../x",
      "http://[::ffff:169.254.169.254]/latest/meta-data",
      "http://[::ffff:a9fe:a9fe]/latest/meta-data",
      "http://2852039166/latest/meta-data",
      "http://0xa9fea9fe/latest/meta-data",
      "http://0xA9.0xFE.0xA9.0xFE/latest/meta-data",
      "http://0251.0376.0251.0376/latest/meta-data",
      "http://169.254.169.254./latest",
      "http://user@169.254.169.254/latest",
      "169.254.169.254/latest",
    ]) {
      expect({ url, v: linTool("read_url_content", { Url: url }).verdict }).toEqual({ url, v: "deny" });
    }
    expect(linTool("read_url_content", { Url: "https://example.com/169.254.169.254" }).verdict).toBe("approve");
  });

  it("content-returning search tools treat host credentials as reads (L0), listing tools stay metadata", () => {
    expect(linTool("grep_search", { SearchPath: "/home/u/.ssh/id_rsa", Query: "BEGIN" }).verdict).toBe("deny");
    expect(linTool("grep_search", { SearchPath: "/home/u/repo/.env", Query: "KEY" }).verdict).toBe("grey");
    expect(linTool("grep_search", { SearchPath: "/home/u/repo/src", Query: "x" }).verdict).toBe("approve");
    expect(linTool("list_directory", { DirectoryPath: "/home/u/repo/.env" }).verdict).toBe("approve");
    expect(linTool("list_directory", { DirectoryPath: "/home/u/.ssh" }).verdict).toBe("grey");
  });

  it("generic shell tool names keep L0 denials but are never auto-approved", () => {
    expect(linTool("bash", { command: "rm -rf ~" }).verdict).toBe("deny");
    expect(linTool("execute_command", { command: "cat ~/.ssh/id_rsa" }).verdict).toBe("deny");
    expect(linTool("shell", { command: "ls" }).verdict).toBe("grey");
  });
});

describe("workspace-fs resolveSafePath", () => {
  const base = mkdtempSync(join(tmpdir(), "agyfx-wsfs-"));
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  const ws = join(base, "ws");
  const outside = join(base, "outside");
  mkdirSync(join(ws, "src"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(ws, "src", "a.ts"), "x");

  it("rejects a dangling symlink that points outside the workspace", () => {
    // Directory junctions need no privilege on Windows, so this half always runs.
    symlinkSync(join(outside, "missing-dir"), join(ws, "evil-dir"), process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveSafePath(ws, "evil-dir/x.txt")).toThrow();
    if (!trySymlink(join(outside, "new-file.txt"), join(ws, "evil-link"))) return;
    expect(() => resolveSafePath(ws, "evil-link")).toThrow();
  });

  it("follows a dangling symlink that stays inside the workspace", () => {
    if (!trySymlink(join(ws, "src", "later.ts"), join(ws, "inner-link"))) return;
    expect(resolveSafePath(ws, "inner-link")).toBe(join(resolveSafePath(ws), "src", "later.ts"));
  });

  it("git status cache expires even under frequent polling", async () => {
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "a.txt"), "a");
    await listWorkspaceTreeAsync(repo);
    writeFileSync(join(repo, "b.txt"), "b");
    // Poll inside the TTL window; each hit must not extend the cache lifetime.
    for (let i = 0; i < 3; i += 1) {
      await Bun.sleep(900);
      await listWorkspaceTreeAsync(repo);
    }
    const entries = await listWorkspaceTreeAsync(repo);
    expect(entries.find((e) => e.name === "b.txt")?.gitStatus).toBe("?");
  }, 10_000);

  it("still resolves ordinary new paths", () => {
    expect(resolveSafePath(ws, "src/new/b.ts")).toBe(join(resolveSafePath(ws), "src", "new", "b.ts"));
    expect(resolveSafePath(ws, "src/a.ts")).toBe(join(resolveSafePath(ws), "src", "a.ts"));
  });
});
