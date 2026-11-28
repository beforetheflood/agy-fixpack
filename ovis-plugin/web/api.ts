import { apiFetch } from "../../../src/lib/api-request-id.ts";
import type {
  AgyFixpackConfig,
  AgyFixpackPaneStatus,
  FsGitChange,
  FsSearchFileGroup,
  FsTreeEntry,
  HookInstallStatus,
  InstalledManifest,
  ModuleSelections,
} from "../shared/types.ts";

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await apiFetch(url, {
    credentials: "same-origin",
    ...init,
    headers,
  });

  let data: (T & { error?: { code?: string; message?: string } }) | null = null;
  try {
    data = (await res.json()) as T & { error?: { code?: string; message?: string } };
  } catch {
    data = null;
  }

  if (!res.ok) {
    throw new Error(data?.error?.message ?? `Request failed (${res.status})`);
  }
  if (data === null) {
    throw new Error("Empty or invalid JSON response from agy-fixpack API.");
  }
  return data;
}

export function fetchPaneStatus(paneId: string, signal?: AbortSignal): Promise<AgyFixpackPaneStatus> {
  return apiJson<AgyFixpackPaneStatus>(`/api/agy-fixpack/status?pane_id=${encodeURIComponent(paneId)}`, { signal });
}

export function fetchConfig(signal?: AbortSignal): Promise<{ config: AgyFixpackConfig }> {
  return apiJson<{ config: AgyFixpackConfig }>("/api/agy-fixpack/config", { signal });
}

export function saveConfig(patch: Partial<AgyFixpackConfig>): Promise<{ ok: boolean; config: AgyFixpackConfig }> {
  return apiJson<{ ok: boolean; config: AgyFixpackConfig }>("/api/agy-fixpack/config", {
    method: "POST",
    body: JSON.stringify(patch),
  });
}

export function compactPaneNow(paneId: string): Promise<{ ok: boolean; message: string; usedPrecomputed?: boolean }> {
  return apiJson<{ ok: boolean; message: string; usedPrecomputed?: boolean }>("/api/agy-fixpack/compact", {
    method: "POST",
    body: JSON.stringify({ pane_id: paneId }),
  });
}

export function precomputePaneNow(paneId: string): Promise<{ ok: boolean; usedFallback?: boolean; status: AgyFixpackPaneStatus }> {
  return apiJson<{ ok: boolean; usedFallback?: boolean; status: AgyFixpackPaneStatus }>("/api/agy-fixpack/precompute", {
    method: "POST",
    body: JSON.stringify({ pane_id: paneId }),
  });
}

export function warmPaneNow(paneId: string): Promise<{ ok: boolean; tag: string | null; reason?: string; status: AgyFixpackPaneStatus }> {
  return apiJson<{ ok: boolean; tag: string | null; reason?: string; status: AgyFixpackPaneStatus }>("/api/agy-fixpack/keepalive/warm", {
    method: "POST",
    body: JSON.stringify({ pane_id: paneId }),
  });
}

export function togglePaneKeepalive(paneId: string, enabled: boolean | null): Promise<{ ok: boolean; status: AgyFixpackPaneStatus }> {
  return apiJson<{ ok: boolean; status: AgyFixpackPaneStatus }>("/api/agy-fixpack/keepalive/toggle", {
    method: "POST",
    body: JSON.stringify({ pane_id: paneId, enabled }),
  });
}

export function installHooksNow(): Promise<{ ok: boolean; hooks: HookInstallStatus }> {
  return apiJson<{ ok: boolean; hooks: HookInstallStatus }>("/api/agy-fixpack/hooks/install", {
    method: "POST",
    body: "{}",
  });
}

export function fetchModulesState(signal?: AbortSignal): Promise<{
  manifest: InstalledManifest | null;
  selections: ModuleSelections;
  hooks: HookInstallStatus;
}> {
  return apiJson("/api/agy-fixpack/modules", { signal });
}

export function applyModulesState(payload: {
  selections: ModuleSelections;
  preset?: "minimal" | "unattended" | "custom";
  projectDir?: string;
}): Promise<{ ok: boolean; errors: string[]; manifest: InstalledManifest | null; externalHints: string[] }> {
  return apiJson("/api/agy-fixpack/modules", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function uninstallModulesState(): Promise<{ ok: boolean; removedHooks: string[]; cleanedRulesPath: string | null }> {
  return apiJson("/api/agy-fixpack/modules", { method: "DELETE" });
}

export function fetchFsTree(paneId: string, subPath = "", signal?: AbortSignal): Promise<{ path: string; entries: FsTreeEntry[] }> {
  const qs = new URLSearchParams({ pane_id: paneId });
  if (subPath) qs.set("path", subPath);
  return apiJson(`/api/agy-fixpack/fs/tree?${qs.toString()}`, { signal });
}

export function fetchFsFiles(paneId: string, query: string, signal?: AbortSignal): Promise<{
  query: string;
  files: Array<{ path: string; relativePath: string; gitStatus: string | null }>;
}> {
  const qs = new URLSearchParams({ pane_id: paneId, q: query, limit: "60" });
  return apiJson(`/api/agy-fixpack/fs/files?${qs.toString()}`, { signal });
}

export function fetchFsSearch(paneId: string, query: string, caseSensitive = false, signal?: AbortSignal): Promise<{
  query: string;
  groups: FsSearchFileGroup[];
}> {
  const qs = new URLSearchParams({ pane_id: paneId, q: query });
  if (caseSensitive) qs.set("case", "1");
  return apiJson(`/api/agy-fixpack/fs/search?${qs.toString()}`, { signal });
}

export function fetchFsChanges(paneId: string, signal?: AbortSignal): Promise<{ changes: FsGitChange[] }> {
  const qs = new URLSearchParams({ pane_id: paneId });
  return apiJson(`/api/agy-fixpack/fs/changes?${qs.toString()}`, { signal });
}
