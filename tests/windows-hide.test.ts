import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// On Windows the background daemon has no console. Every console program it (or a hook) starts without
// windowsHide gets a brand-new terminal window, which shows up as a window flashing every poll interval.
// This guard makes sure each child-process call in src/ asks for a hidden window, except the deliberate
// foreground ones listed below.
const ROOT = join(import.meta.dir, "..");
const FOREGROUND_OR_POSIX_ONLY = [
  // agy itself in the user's terminal (stdio inherited): must stay visible
  "src/core/agy-wrapper.ts:defaultSpawnInherit",
  // `ps` is only called on POSIX
  "src/cli/installer.ts:ps",
];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|mjs)$/.test(name)) out.push(p);
  }
  return out;
}

describe("Windows: background child processes never open a console window", () => {
  it("every spawn / exec call in src passes windowsHide: true", () => {
    const missing: string[] = [];
    for (const file of walk(join(ROOT, "src"))) {
      const rel = relative(ROOT, file).split("\\").join("/");
      const src = readFileSync(file, "utf8");
      const re = /\b(?:Bun\.spawn|Bun\.spawnSync|spawnSync|spawn|execSync|execFileSync|execFile)\(/g;
      for (let m = re.exec(src); m; m = re.exec(src)) {
        const before = src.slice(Math.max(0, m.index - 1), m.index);
        if (before === "." && !m[0].startsWith("Bun.")) continue; // e.g. regex.exec / other methods
        const line = src.slice(0, m.index).split("\n").length;
        // the call's own text up to its closing paren (good enough: options objects are short)
        let depth = 0;
        let end = m.index + m[0].length - 1;
        for (; end < src.length; end++) {
          if (src[end] === "(") depth++;
          else if (src[end] === ")" && --depth === 0) break;
        }
        const call = src.slice(m.index, end + 1);
        if (/windowsHide:\s*true/.test(call)) continue;
        const fnName = [...src.slice(0, m.index).matchAll(/function\s+(\w+)/g)].pop()?.[1] ?? "";
        const key = /"ps"/.test(call) ? `${rel}:ps` : `${rel}:${fnName}`;
        if (FOREGROUND_OR_POSIX_ONLY.includes(key)) continue;
        missing.push(`${rel}:${line} (${key})`);
      }
    }
    expect(missing).toEqual([]);
  });
});
