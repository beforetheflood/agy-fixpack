import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { HerdrPane } from "../../../shared/protocol.ts";
import { sessionSnapshot } from "../../../server/herdr/client.ts";
import { resolveAgyStore } from "../../../server/agy-store.ts";
import { crossSiteFileRead } from "../../../server/file-view.ts";
import { badRequest, conflictResponse, errorResponse, jsonResponse, readJsonObject, setRequestRoute } from "../../../server/http.ts";
import type { ServerContext } from "../../../server/dispatch.ts";
import type { AgyFixpackConfig, AgyFixpackPaneStatus, ModuleSelections } from "../shared/types.ts";
import { getHookInstallStatus, installAgyFixpackHooks, uninstallAgyFixpackHooks } from "../core/agy-binding.ts";
import { executeCompactionForPane, triggerPrecomputeForPane } from "../core/compaction/controller.ts";
import { readTranscriptTelemetry } from "../core/compaction/extractor.ts";
import {
  classifyKeepaliveModelFamily,
  estimateKeepalivePingCostTokens,
  isKeepaliveEnabledForPane,
  resolveKeepaliveIntervalSec,
  warmPaneOnce,
} from "../core/keepalive.ts";
import { getAgyFixpackState, type AgyFixpackState } from "../core/state.ts";
import {
  fuzzySearchWorkspaceFilesAsync,
  listGitChangesAsync,
  listWorkspaceTreeAsync,
  searchWorkspaceContentAsync,
} from "../core/workspace-fs.ts";
import {
  applyModuleSelections,
  getEffectiveSelections,
  readInstalledManifest,
  uninstallAll,
} from "../cli/installer.ts";
import { createOvisHerdrBridge } from "./index.ts";

export interface AgyFixpackAccessFlags {
  readOnly: boolean;
  owner: boolean;
}

const SAFE_API_KEY_ENV_RE = /^(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY|DEEPSEEK_API_KEY|AGY_[A-Z0-9_]+|LLM_[A-Z0-9_]+)$/;

function validateSummarizerConfigPatch(patch: Partial<AgyFixpackConfig>): string | null {
  const sum = patch.summarizer;
  if (!sum) return null;
  if (typeof sum.apiKeyEnv === "string" && sum.apiKeyEnv.trim()) {
    if (!SAFE_API_KEY_ENV_RE.test(sum.apiKeyEnv.trim())) {
      return "summarizer.apiKeyEnv must be a recognized LLM API key environment variable name.";
    }
  }
  if (typeof sum.apiBaseUrl === "string" && sum.apiBaseUrl.trim()) {
    let parsed: URL;
    try {
      parsed = new URL(sum.apiBaseUrl.trim());
    } catch {
      return "summarizer.apiBaseUrl must be a valid URL.";
    }
    const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
      return "summarizer.apiBaseUrl must use https:// (or http:// on loopback).";
    }
  }
  return null;
}

async function listLivePanes(): Promise<HerdrPane[]> {
  try {
    return (await sessionSnapshot()).panes;
  } catch {
    return [];
  }
}

async function findPane(paneId: string): Promise<HerdrPane | null> {
  const panes = await listLivePanes();
  return panes.find((p) => p.pane_id === paneId) ?? null;
}

function resolveStore(ctx: ServerContext): AgyFixpackState {
  return getAgyFixpackState(ctx.services.options.stateDir);
}

function buildPaneStatus(paneId: string, pane: HerdrPane | null, store: AgyFixpackState): AgyFixpackPaneStatus {
  const config = store.getConfig();
  const rt = store.getPane(paneId);
  const eligible = pane?.agent === "agy";

  if (eligible && rt?.transcriptPath) {
    const fresh = readTranscriptTelemetry(rt.transcriptPath);
    if (fresh) store.updateTelemetry(paneId, fresh);
  }

  const telemetry = rt?.telemetry ?? null;
  const effectiveKeepalive = isKeepaliveEnabledForPane(config, rt?.keepalive.enabledOverride ?? null);
  const modelFamily = classifyKeepaliveModelFamily(telemetry?.model);
  const downgradedTo120s = rt?.keepalive.downgradedTo120s ?? false;
  const abortedByCold120s = rt?.keepalive.abortedByCold120s ?? false;
  const pingsInCurrentIdle = rt?.keepalive.pingsInCurrentIdle ?? 0;
  const currentIntervalSec =
    rt?.keepalive.currentIntervalSec ??
    (abortedByCold120s ? null : resolveKeepaliveIntervalSec(config, modelFamily, downgradedTo120s, pingsInCurrentIdle));

  return {
    paneId,
    agent: pane?.agent ?? null,
    eligible,
    generation: rt?.generation ?? 1,
    segmentCount: rt?.segments.length ?? 0,
    contextCap: config.contextCap,
    precomputeThreshold: Math.max(20_000, config.contextCap - config.precomputeLead),
    telemetry,
    precompute: rt?.precompute ?? { phase: "idle", readyAt: null, computedAtTokens: null, error: null },
    keepalive: {
      effectiveEnabled: effectiveKeepalive,
      enabledOverride: rt?.keepalive.enabledOverride ?? null,
      pingsInCurrentIdle,
      maxPingsPerIdle: config.keepalive.maxPingsPerIdle,
      nextPingAtMs: rt?.keepalive.nextPingAtMs ?? null,
      lastPingAtMs: rt?.keepalive.lastPingAtMs ?? null,
      totalPings: rt?.keepalive.totalPings ?? 0,
      roiEligible: (telemetry?.usedTokens ?? 0) >= config.keepalive.minTokensRoi,
      currentIntervalSec,
      downgradedTo120s,
      abortedByCold120s,
      lastPingCacheHitRate: rt?.keepalive.lastPingCacheHitRate ?? null,
      estimatedPingCostTokens: abortedByCold120s
        ? null
        : estimateKeepalivePingCostTokens(telemetry?.usedTokens ?? 0, modelFamily),
      modelFamily,
    },
    compacting: rt?.compacting ?? false,
    lastCompactedAtMs: rt?.lastCompactedAtMs ?? null,
    lastError: rt?.lastError ?? null,
    hooks: getHookInstallStatus(),
    alerts: store.getAlerts(paneId),
  };
}

async function resolvePaneWorkspaceRoot(url: URL): Promise<{ root: string } | { error: Response }> {
  const paneId = url.searchParams.get("pane_id");
  if (!paneId) return { error: badRequest("missing_pane_id", "pane_id is required.") };
  const pane = await findPane(paneId);
  if (!pane) return { error: jsonResponse({ error: { code: "pane_not_found", message: "Pane not found." } }, 404) };
  const root = pane.foreground_cwd ?? pane.cwd ?? null;
  if (!root || !existsSync(root)) {
    return { error: jsonResponse({ error: { code: "no_workspace_folder", message: "Pane has no readable workspace folder." } }, 404) };
  }
  return { root };
}

async function validateProjectDir(candidate: unknown): Promise<{ dir?: string; error?: Response }> {
  if (candidate === undefined || candidate === null || candidate === "") return {};
  if (typeof candidate !== "string") {
    return { error: badRequest("invalid_project_dir", "projectDir must be a string.") };
  }
  if (!existsSync(candidate)) {
    return { error: badRequest("invalid_project_dir", "projectDir does not exist.") };
  }
  let canonical: string;
  try {
    if (!statSync(candidate).isDirectory()) {
      return { error: badRequest("invalid_project_dir", "projectDir must be a directory.") };
    }
    canonical = realpathSync(resolve(candidate));
  } catch {
    return { error: badRequest("invalid_project_dir", "projectDir could not be resolved.") };
  }

  const panes = await listLivePanes();
  const allowedRoots = new Set<string>();
  try { allowedRoots.add(realpathSync(process.cwd()).toLowerCase()); } catch {}
  for (const p of panes) {
    for (const dir of [p.cwd, p.foreground_cwd]) {
      if (!dir) continue;
      try { allowedRoots.add(realpathSync(resolve(dir)).toLowerCase()); } catch {}
    }
  }
  if (!allowedRoots.has(canonical.toLowerCase())) {
    return { error: jsonResponse({ error: { code: "forbidden", message: "projectDir must match an active workspace folder." } }, 403) };
  }
  return { dir: canonical };
}

function fsErrorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  if (/traversal|forbidden|absolute|invalid path|null byte/i.test(message)) {
    return badRequest("invalid_path", "Path must stay inside the pane workspace.");
  }
  const code = (error as { code?: string } | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return jsonResponse({ error: { code: "not_found", message: "The requested path does not exist." } }, 404);
  }
  if (code === "EACCES" || code === "EPERM") {
    return jsonResponse({ error: { code: "forbidden", message: "Permission denied for the requested path." } }, 403);
  }
  return errorResponse(error);
}

/**
 * Thin API router mounted inside Ovis `server/dispatch.ts` before the `/api/` 404 fallback.
 */
export async function handleAgyFixpackRequest(
  request: Request,
  url: URL,
  pathname: string,
  ctx: ServerContext,
  access: AgyFixpackAccessFlags = { readOnly: false, owner: true },
): Promise<Response | null> {
  if (!pathname.startsWith("/api/agy-fixpack/")) return null;

  const isMutating = request.method !== "GET" && request.method !== "HEAD";
  if (isMutating && access.readOnly) {
    return jsonResponse({ error: { code: "read_only", message: "this device can only watch" } }, 403);
  }

  const store = resolveStore(ctx);
  const bridge = createOvisHerdrBridge();

  if (pathname === "/api/agy-fixpack/status") {
    setRequestRoute(pathname);
    if (request.method !== "GET") return badRequest("method_not_allowed", "Use GET.");
    const paneId = url.searchParams.get("pane_id");
    if (!paneId) {
      return jsonResponse({
        config: store.getConfig(),
        hooks: getHookInstallStatus(),
        manifest: readInstalledManifest(store.stateDir),
        panes: store.listPanes().map((p) => ({
          paneId: p.paneId,
          generation: p.generation,
          usedTokens: p.telemetry?.usedTokens ?? null,
        })),
      }, 200, { "cache-control": "no-store" });
    }
    const pane = await findPane(paneId);
    return jsonResponse(buildPaneStatus(paneId, pane, store), 200, { "cache-control": "no-store" });
  }

  if (pathname === "/api/agy-fixpack/config") {
    setRequestRoute(pathname);
    if (request.method === "GET") {
      return jsonResponse({ config: store.getConfig() }, 200, { "cache-control": "no-store" });
    }
    if (request.method === "POST" || request.method === "PUT") {
      if (!access.owner) {
        return jsonResponse({ error: { code: "owner_only", message: "Only the owner device can change agy-fixpack configuration." } }, 403);
      }
      const body = await readJsonObject(request);
      if (body instanceof Response) return body;
      const patch = body as Partial<AgyFixpackConfig>;
      const validationErr = validateSummarizerConfigPatch(patch);
      if (validationErr) return badRequest("invalid_config", validationErr);
      const updated = store.updateConfig(patch);
      return jsonResponse({ ok: true, config: updated });
    }
    return badRequest("method_not_allowed", "Use GET or POST.");
  }

  if (pathname === "/api/agy-fixpack/compact") {
    setRequestRoute(pathname);
    if (request.method !== "POST") return badRequest("method_not_allowed", "Use POST.");
    const body = await readJsonObject(request);
    if (body instanceof Response) return body;
    const paneId = typeof body["pane_id"] === "string" ? body["pane_id"] : "";
    if (!paneId) return badRequest("missing_pane_id", "pane_id is required.");
    const pane = await findPane(paneId);
    if (!pane) return jsonResponse({ error: { code: "pane_not_found", message: "Pane not found." } }, 404);
    if (pane.agent !== "agy") {
      return conflictResponse("not_agy_pane", "Compaction is strictly restricted to agy panes.");
    }
    const result = await executeCompactionForPane(pane, {
      manual: true,
      deps: { store, bridge, resolveStore: (p) => resolveAgyStore(p as HerdrPane) },
    });
    if (!result.ok) {
      return jsonResponse({ error: { code: "compaction_failed", message: result.message }, result }, 409);
    }
    return jsonResponse(result, 200);
  }

  if (pathname === "/api/agy-fixpack/precompute") {
    setRequestRoute(pathname);
    if (request.method !== "POST") return badRequest("method_not_allowed", "Use POST.");
    const body = await readJsonObject(request);
    if (body instanceof Response) return body;
    const paneId = typeof body["pane_id"] === "string" ? body["pane_id"] : "";
    if (!paneId) return badRequest("missing_pane_id", "pane_id is required.");
    const pane = await findPane(paneId);
    if (!pane) return jsonResponse({ error: { code: "pane_not_found", message: "Pane not found." } }, 404);
    if (pane.agent !== "agy") {
      return conflictResponse("not_agy_pane", "Precomputation is strictly restricted to agy panes.");
    }
    const handoff = await triggerPrecomputeForPane(pane, {
      store,
      bridge,
      resolveStore: (p) => resolveAgyStore(p as HerdrPane),
    });
    return jsonResponse({
      ok: handoff !== null,
      usedFallback: handoff?.usedFallback ?? false,
      status: buildPaneStatus(paneId, pane, store),
    });
  }

  if (pathname === "/api/agy-fixpack/keepalive/warm") {
    setRequestRoute(pathname);
    if (request.method !== "POST") return badRequest("method_not_allowed", "Use POST.");
    const body = await readJsonObject(request);
    if (body instanceof Response) return body;
    const paneId = typeof body["pane_id"] === "string" ? body["pane_id"] : "";
    if (!paneId) return badRequest("missing_pane_id", "pane_id is required.");
    const pane = await findPane(paneId);
    if (!pane) return jsonResponse({ error: { code: "pane_not_found", message: "Pane not found." } }, 404);
    if (pane.agent !== "agy") {
      return conflictResponse("not_agy_pane", "Keepalive is strictly restricted to agy panes.");
    }
    const res = await warmPaneOnce(pane, { store, bridge });
    const status = buildPaneStatus(paneId, pane, store);
    if (!res.ok) {
      return jsonResponse({ error: { code: "warm_skipped", message: res.reason ?? "Keepalive warm skipped." }, status }, 409);
    }
    return jsonResponse({ ...res, status }, 200);
  }

  if (pathname === "/api/agy-fixpack/keepalive/toggle") {
    setRequestRoute(pathname);
    if (request.method !== "POST") return badRequest("method_not_allowed", "Use POST.");
    const body = await readJsonObject(request);
    if (body instanceof Response) return body;
    const paneId = typeof body["pane_id"] === "string" ? body["pane_id"] : "";
    if (!paneId) return badRequest("missing_pane_id", "pane_id is required.");
    const pane = await findPane(paneId);
    if (!pane) return jsonResponse({ error: { code: "pane_not_found", message: "Pane not found." } }, 404);
    if (pane.agent !== "agy") {
      return conflictResponse("not_agy_pane", "Keepalive is strictly restricted to agy panes.");
    }
    const enabled = body["enabled"] === null ? null : Boolean(body["enabled"]);
    store.setKeepaliveOverride(paneId, enabled);
    return jsonResponse({ ok: true, status: buildPaneStatus(paneId, pane, store) });
  }

  if (pathname === "/api/agy-fixpack/hooks/status") {
    setRequestRoute(pathname);
    if (request.method !== "GET") return badRequest("method_not_allowed", "Use GET.");
    return jsonResponse(getHookInstallStatus(), 200, { "cache-control": "no-store" });
  }

  if (pathname === "/api/agy-fixpack/hooks/install") {
    setRequestRoute(pathname);
    if (request.method !== "POST") return badRequest("method_not_allowed", "Use POST.");
    if (!access.owner) {
      return jsonResponse({ error: { code: "owner_only", message: "Only the owner device can install host hooks." } }, 403);
    }
    try {
      const selections = getEffectiveSelections(store.stateDir);
      const cfg = store.getConfig();
      const status = installAgyFixpackHooks({
        stateDir: store.stateDir,
        sessionStart: true,
        subagentGuard: selections.moduleA.subagentBudgetGuard,
        moduleB: selections.moduleB,
        moduleD: selections.moduleD,
        stopGuard: selections.moduleE.stopTestGate,
        warnTokens: cfg.subagent.warnTokens,
        hardLimitTokens: cfg.subagent.hardLimitTokens,
      });
      return jsonResponse({ ok: true, hooks: status });
    } catch (error) {
      return conflictResponse("hooks_install_failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (pathname === "/api/agy-fixpack/hooks/uninstall") {
    setRequestRoute(pathname);
    if (request.method !== "POST") return badRequest("method_not_allowed", "Use POST.");
    if (!access.owner) {
      return jsonResponse({ error: { code: "owner_only", message: "Only the owner device can uninstall host hooks." } }, 403);
    }
    try {
      const { status, removedKeys } = uninstallAgyFixpackHooks();
      return jsonResponse({ ok: true, hooks: status, removedKeys });
    } catch (error) {
      return conflictResponse("hooks_uninstall_failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (pathname === "/api/agy-fixpack/modules") {
    setRequestRoute(pathname);
    if (request.method === "GET") {
      return jsonResponse({
        manifest: readInstalledManifest(store.stateDir),
        selections: getEffectiveSelections(store.stateDir),
        hooks: getHookInstallStatus(),
      }, 200, { "cache-control": "no-store" });
    }
    if (!access.owner) {
      return jsonResponse({ error: { code: "owner_only", message: "Only the owner device can install or uninstall agy-fixpack modules." } }, 403);
    }
    if (request.method === "POST") {
      const body = await readJsonObject(request);
      if (body instanceof Response) return body;
      const selections = body["selections"] as ModuleSelections | undefined;
      if (!selections || typeof selections !== "object") {
        return badRequest("invalid_selections", "selections object is required.");
      }
      const checkedDir = await validateProjectDir(body["projectDir"]);
      if (checkedDir.error) return checkedDir.error;

      const preset = body["preset"] === "minimal" || body["preset"] === "unattended" ? body["preset"] : "custom";
      try {
        const result = applyModuleSelections({
          selections,
          preset,
          stateDir: store.stateDir,
          projectDir: checkedDir.dir,
          store,
        });
        if (!result.ok) {
          return jsonResponse({
            error: { code: "invalid_selections", message: result.errors.join("; ") },
            errors: result.errors,
          }, 400);
        }
        return jsonResponse(result, 200);
      } catch (error) {
        return conflictResponse("modules_apply_failed", error instanceof Error ? error.message : String(error));
      }
    }
    if (request.method === "DELETE") {
      try {
        const res = uninstallAll({ stateDir: store.stateDir, store });
        return jsonResponse({ ok: true, ...res });
      } catch (error) {
        return conflictResponse("modules_uninstall_failed", error instanceof Error ? error.message : String(error));
      }
    }
    return badRequest("method_not_allowed", "Use GET, POST or DELETE.");
  }

  if (pathname.startsWith("/api/agy-fixpack/fs/")) {
    setRequestRoute(pathname);
    if (request.method !== "GET") return badRequest("method_not_allowed", "Use GET.");
    if (access.readOnly) {
      return jsonResponse({ error: { code: "read_only", message: "this device can only watch" } }, 403);
    }
    if (crossSiteFileRead(request)) {
      return jsonResponse({ error: { code: "cross_site_forbidden", message: "Cross-site workspace file reads are forbidden." } }, 403);
    }
    if (ctx.services.options.localFiles === false) {
      return jsonResponse({ error: { code: "unsupported", message: "Workspace browsing is unavailable when local files are disabled." } }, 501);
    }

    const resolved = await resolvePaneWorkspaceRoot(url);
    if ("error" in resolved) return resolved.error;
    const { root } = resolved;

    if (pathname === "/api/agy-fixpack/fs/tree") {
      const subPath = url.searchParams.get("path") ?? "";
      try {
        const entries = await listWorkspaceTreeAsync(root, subPath);
        return jsonResponse({ path: subPath, entries }, 200, { "cache-control": "no-store" });
      } catch (error) {
        return fsErrorResponse(error);
      }
    }

    if (pathname === "/api/agy-fixpack/fs/files") {
      const query = url.searchParams.get("q") ?? "";
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 60) || 60));
      try {
        const files = await fuzzySearchWorkspaceFilesAsync(root, query, limit);
        return jsonResponse({ query, files }, 200, { "cache-control": "no-store" });
      } catch (error) {
        return fsErrorResponse(error);
      }
    }

    if (pathname === "/api/agy-fixpack/fs/search") {
      const query = url.searchParams.get("q") ?? "";
      const caseSensitive = url.searchParams.get("case") === "1";
      try {
        const groups = await searchWorkspaceContentAsync(root, query, { caseSensitive });
        return jsonResponse({ query, groups }, 200, { "cache-control": "no-store" });
      } catch (error) {
        return fsErrorResponse(error);
      }
    }

    if (pathname === "/api/agy-fixpack/fs/changes") {
      try {
        const changes = await listGitChangesAsync(root);
        return jsonResponse({ changes }, 200, { "cache-control": "no-store" });
      } catch (error) {
        return fsErrorResponse(error);
      }
    }
  }

  return jsonResponse({ error: { code: "not_found", message: `Unknown agy-fixpack endpoint ${pathname}` } }, 404);
}
