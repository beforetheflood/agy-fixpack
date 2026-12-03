import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Panes the wrapper created in a plain terminal end when the user leaves that terminal. The wrapper ends its pane
// itself on exit or on a terminal-close signal; when it is killed outright, the daemon finds the record of a dead
// wrapper and ends the pane, so agy never keeps running (and holding its conversation) with nobody attached.

interface OwnedPaneRecord {
  pane: string;
  wrapperPid: number;
  startedAt: number;
}

function ownedDir(pluginDir: string): string {
  return join(pluginDir, "owned-panes");
}

function fileFor(pluginDir: string, pane: string): string {
  return join(ownedDir(pluginDir), `${pane.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
}

export function recordOwnedPane(pluginDir: string, pane: string, wrapperPid: number, nowMs = Date.now()): void {
  try {
    mkdirSync(ownedDir(pluginDir), { recursive: true });
    const rec: OwnedPaneRecord = { pane, wrapperPid, startedAt: nowMs };
    writeFileSync(fileFor(pluginDir, pane), JSON.stringify(rec) + "\n", "utf8");
  } catch {}
}

export function forgetOwnedPane(pluginDir: string, pane: string): void {
  try { rmSync(fileFor(pluginDir, pane), { force: true }); } catch {}
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string } | null)?.code === "EPERM";
  }
}

/**
 * Ends every owned pane whose wrapper process is gone. `livePanes` limits it to panes herdr still reports;
 * records of panes herdr no longer has are dropped. Returns the panes that were ended.
 */
export async function reapOrphanedPanes(
  pluginDir: string,
  livePanes: ReadonlySet<string>,
  endPane: (pane: string) => Promise<void>,
  isAlive: (pid: number) => boolean = defaultIsAlive,
): Promise<string[]> {
  const dir = ownedDir(pluginDir);
  if (!existsSync(dir)) return [];
  const ended: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  for (const name of names) {
    const file = join(dir, name);
    let rec: Partial<OwnedPaneRecord> | null = null;
    try {
      rec = JSON.parse(readFileSync(file, "utf8")) as Partial<OwnedPaneRecord>;
    } catch {
      rec = null;
    }
    if (!rec || typeof rec.pane !== "string" || typeof rec.wrapperPid !== "number") {
      try { rmSync(file, { force: true }); } catch {}
      continue;
    }
    if (!livePanes.has(rec.pane)) {
      try { rmSync(file, { force: true }); } catch {}
      continue;
    }
    if (isAlive(rec.wrapperPid)) continue;
    try {
      await endPane(rec.pane);
      ended.push(rec.pane);
    } catch {}
    try { rmSync(file, { force: true }); } catch {}
  }
  return ended;
}
