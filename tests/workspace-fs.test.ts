import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fuzzySearchWorkspaceFiles,
  listGitChanges,
  listWorkspaceTree,
  resolveSafePath,
  searchWorkspaceContent,
} from "../src/core/workspace-fs.ts";

describe("workspace-fs: tree, git badges, fuzzy open, content search & traversal guard", () => {
  it("lists lazy tree with git badges, fuzzy finds files, searches content, and blocks traversal", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-fs-"));
    try {
      execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
      mkdirSync(join(dir, "src", "nested"), { recursive: true });
      writeFileSync(join(dir, "README.md"), "# Hello Workspace\n");
      writeFileSync(join(dir, "src", "index.ts"), "export const magicToken = 'AGY_FIXPACK_NEEDLE_42';\n");
      writeFileSync(join(dir, "src", "nested", "helper.ts"), "export function helper() { return 1; }\n");

      const rootEntries = listWorkspaceTree(dir);
      expect(rootEntries[0]?.kind).toBe("dir");
      expect(rootEntries[0]?.name).toBe("src");
      expect(rootEntries.find((e) => e.name === "README.md")?.gitStatus).toBe("?");

      const fuzzy = fuzzySearchWorkspaceFiles(dir, "hlpr");
      expect(fuzzy.some((f) => f.relativePath === "src/nested/helper.ts")).toBe(true);

      const search = searchWorkspaceContent(dir, "AGY_FIXPACK_NEEDLE_42");
      expect(search.length).toBe(1);
      expect(search[0]?.relativePath).toBe("src/index.ts");
      expect(search[0]?.matches[0]?.line).toBe(1);

      const changes = listGitChanges(dir);
      expect(changes.some((c) => c.relativePath === "README.md" && c.status === "untracked")).toBe(true);

      expect(() => resolveSafePath(dir, "../../outside.txt")).toThrow(/traversal/i);
      expect(() => resolveSafePath(dir, "\\\\attacker\\share\\x")).toThrow(/traversal/i);
      expect(() => resolveSafePath(dir, "foo\0bar")).toThrow(/null byte/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
