import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runOvisCommand } from "../src/cli/ovis.ts";

const PKG_ROOT = resolve(import.meta.dir, "..");

function git(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
}

function createOvisFixtureRepo(dir: string): void {
  mkdirSync(join(dir, "server", "herdr"), { recursive: true });
  mkdirSync(join(dir, "src", "components"), { recursive: true });
  mkdirSync(join(dir, "src", "lib"), { recursive: true });
  mkdirSync(join(dir, "shared"), { recursive: true });

  writeFileSync(
    join(dir, "server", "agy-store.ts"),
    [
      'import { dlopen, FFIType, ptr } from "bun:ffi";',
      'import type { HerdrPane } from "../shared/protocol.ts";',
      'import { paneProcessInfo } from "./herdr/client.ts";',
      'import { agyStartScreenUnused } from "./start-screen.ts";',
      "",
      "export interface AgyStore { root: string; session: string; path: string; pid: number; started: string }",
      "const LOCK = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.lock$/i;",
      "",
      "async function agyPaneProcess(paneId: string) { return paneProcessInfo(paneId); }",
      "",
      "export async function resolveAgyStore(pane: HerdrPane): Promise<AgyStore | null> {",
      '  if (pane.agent !== "agy") return null;',
      "  try {",
      "    const owner = await agyPaneProcess(pane.pane_id);",
      "    if (!owner) return null;",
      "  } catch {}",
      "  return null;",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(dir, "server", "conversation.ts"),
    [
      'import { forgetGrokState, GROK_IMAGE_REF, grokImage, grokProjection, grokToolOutput } from "./grok.ts";',
      'import { resolveGrokStore } from "./grok-store.ts";',
      'import { AGY_CATALOG_BYTES, AgyUnavailable, agyCatalogOffThread, agyDatabasePath, agyToolOutput, forgetAgyState, parseAgyTranscript, withAgyHistory, type AgyProjection } from "./agy.ts";',
      'import { agyFreshSession, resolveAgyStore, sameAgyStore, type AgyStore } from "./agy-store.ts";',
      'import { FileBusyError } from "./file-pool.ts";',
      'import { museSession, museToolOutput, MuseUnavailable, parseMuseTranscript } from "./muse.ts";',
      'import { MuseLogUnreadable, resolveMuseSession } from "./muse-store.ts";',
      "",
      "async function readPaneConversation(paneId: string, resolved: any, page: any, answer: any) {",
      "  if (resolved.source === \"copilot\") {",
      "      || copilotHistoryIdentity(resolved.path) !== history) throw new HistoryChanged();",
      "    return bindCopilotAnswer(answer, prefix);",
      "  }",
      "  if (agyScreen !== null) {",
      "    // Enrich the response, never the shared page.",
      "    // Live screen wins when readable (e.g. a /model switch before the next turn);",
      "    return answer;",
      "  }",
      "  return answer;",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(dir, "server", "dispatch.ts"),
    [
      'import { MachineRelay, type RelayReceiptIds } from "./machine-relay.ts";',
      'import { RECEIPT_RESUME_ID } from "../shared/receipt-resume.ts";',
      'import { sameOrigin } from "./machine-security.ts";',
      'import { handlePluginRequest } from "./plugin-routes.ts";',
      'import type { createServer } from "./index.ts";',
      'import type { TailnetIdentity } from "./tailscale.ts";',
      'import type { CLIProxyRoutes } from "./cliproxy-routes.ts";',
      "",
      "export async function handleRequest(request: Request, ctx: any): Promise<Response> {",
      "  const url = new URL(request.url);",
      "  const pathname = url.pathname;",
      "  const readOnly = false;",
      "  const access = true;",
      "  const ownerAccess = (a: boolean) => a;",
      "  {",
      "    {",
      "    }",
      "  }",
      "",
      '  if (pathname.startsWith("/api/")) {',
      '    return jsonResponse({ error: { code: "not_found", message: `unknown endpoint ${pathname}` } }, 404);',
      "  }",
      '  return new Response("ok");',
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(dir, "server", "index.ts"),
    [
      'import { holdCommandHistory } from "./claude-command-history.ts";',
      'import { holdFilePool } from "./file-pool.ts";',
      'import type { MachineHc } from "./herdr-core/machine-files.ts";',
      'import { handleRequest, type RequestServices, type ServerContext } from "./dispatch.ts";',
      'import { lanHttpsCertificate, lanHttpsConfig, privateLanAddresses, privateLanPeer, type LanHttpsConfig } from "./lan-https.ts";',
      "",
      "",
      "export function createServer(options: { stateDir: string; localFiles?: boolean }) {",
      "  const stateDir = options.stateDir;",
      "  const releaseFilePool = holdFilePool();",
      "  const releaseCommandHistory = holdCommandHistory();",
      "  core.start();",
      "",
      "  // No deferred listener from a failed HTTP/LAN bind may replace a running server's hub.",
      '  if (acp && process.platform !== "win32" && hcMachine() === null) {',
      "    return {",
      "      serve() {",
      "      });",
      "    },",
      "    stop() {",
      "      services.runtimeMove?.stop();",
      "      accountMove?.stop();",
      "      accountMailbox.stop();",
      "    };",
      "  }",
      "  return { stop() {} };",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(dir, "src", "App.tsx"),
    [
      'import { useNotificationState, useNotificationSwitch } from "./lib/useNotificationState.ts";',
      'import { alertsBell } from "./lib/alertsBell.ts";',
      'import { Droplet } from "./components/Droplet.tsx";',
      'import { MarkdownLinkMenu } from "./components/MarkdownLinkMenu.tsx";',
      'import { paneDragData, PANE_DRAG_TYPE, slotSide, type SplitSlot, type SplitTarget } from "./lib/split.ts";',
      'import { paneMoveNotice, useLayoutNotice, useLayoutRefused, useMoveRefused } from "./lib/useLayoutNotice.ts";',
      'import { PaneCoveredContext, PaneFollowContext, PanePressContext } from "./lib/paneSubmitContext.ts";',
      "",
      "export function App() {",
      "  return (",
      "    <div>",
      "      {unsentFor && <UnsentTextDialog machines={machines} target={unsentFor} canRecover={unsentFor.pane.agent != null} onClose={closeUnsent} onRecover={recover} />}",
      '      <CommandPalette key={selectedMachineId} machines={sidebarMachines} onSelect={selectTarget} open={paletteOpen} initialQuery={paletteQuery} onClose={() => setPaletteOpen(false)} snapshot={snapshot} online={selectedMachine?.state === "connected"} selectedPaneId={selectedPaneId}',
      '        view={terminalPeek !== null ? "terminal" : view} actions={actions} watching={viewOnly(selectedMachineId)} inboxMode={inMode} />',
      "      <MarkdownLinkMenu />",
      "    </div></AppLayoutContext.Provider></MachineContext.Provider></MachineSessionsProvider>",
      "    </MachineRosterContext.Provider>",
      "  );",
      "}",
      "",
    ].join("\n"),
  );

  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.invalid"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "fixture base"]);
}

describe("ovis-patcher: standalone install, idempotent sync, status, and clean revert", () => {
  it("clones Ovis fixture, syncs plugins/agy-fixpack, applies patches/ovis-host.patch idempotently, and reverts cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-fixpack-ovis-"));
    const fixtureRepo = join(tmp, "ovis-upstream");
    const installDir = join(tmp, "ovis-installed");
    try {
      mkdirSync(fixtureRepo, { recursive: true });
      createOvisFixtureRepo(fixtureRepo);

      // 1. Install
      const inst = runOvisCommand({
        action: "install",
        dir: installDir,
        ovisSource: fixtureRepo,
        skipBuild: true,
        packageRoot: PKG_ROOT,
      });
      expect(inst.message).toContain("succeeded");
      expect(inst.ok).toBe(true);
      expect(inst.patchApplied).toBe(true);
      expect(inst.pluginSynced).toBe(true);
      expect(existsSync(join(installDir, "plugins", "agy-fixpack", "manifest.json"))).toBe(true);
      expect(existsSync(join(installDir, "plugins", "agy-fixpack", "core", "state.ts"))).toBe(true);
      expect(existsSync(join(installDir, "plugins", "agy-fixpack", "web", "AgyFixpackHost.tsx"))).toBe(true);
      expect(readFileSync(join(installDir, "server", "agy-store.ts"), "utf8")).toContain("resolveAgyStoreFromHook");
      expect(readFileSync(join(installDir, "src", "App.tsx"), "utf8")).toContain("AgyFixpackHost");

      // 2. Idempotent re-install / status check
      const st = runOvisCommand({ action: "status", dir: installDir, packageRoot: PKG_ROOT });
      expect(st.ok).toBe(true);
      expect(st.patchApplied).toBe(true);
      expect(st.pluginSynced).toBe(true);

      const second = runOvisCommand({
        action: "install",
        dir: installDir,
        ovisSource: fixtureRepo,
        skipBuild: true,
        packageRoot: PKG_ROOT,
      });
      expect(second.ok).toBe(true);
      expect(second.patchApplied).toBe(true);

      // 3. Uninstall cleanly reverts all 5 files and removes plugins/agy-fixpack/
      const un = runOvisCommand({ action: "uninstall", dir: installDir, packageRoot: PKG_ROOT });
      expect(un.ok).toBe(true);
      expect(un.patchApplied).toBe(false);
      expect(un.pluginSynced).toBe(false);
      expect(existsSync(join(installDir, "plugins", "agy-fixpack"))).toBe(false);
      expect(readFileSync(join(installDir, "server", "agy-store.ts"), "utf8")).not.toContain("resolveAgyStoreFromHook");
      expect(readFileSync(join(installDir, "src", "App.tsx"), "utf8")).not.toContain("AgyFixpackHost");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 25_000);
});
