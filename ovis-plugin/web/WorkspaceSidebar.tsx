import { useCallback, useEffect, useRef, useState } from "react";
import type { FsGitChange, FsSearchFileGroup, FsTreeEntry } from "../shared/types.ts";
import { fetchFsChanges, fetchFsSearch, fetchFsTree } from "./api.ts";

export type SidebarTab = "explorer" | "search" | "changes";

interface WorkspaceSidebarProps {
  open: boolean;
  activeTab: SidebarTab;
  paneId: string | null;
  onTabChange: (tab: SidebarTab) => void;
  onClose: () => void;
  onOpenFile: (relativePath: string, line?: number) => void;
  onOpenChangeDiff: (change: FsGitChange) => void;
}

function badgeClass(code: string | null): string {
  if (!code) return "";
  if (code === "?" || code === "A") return "is-u";
  if (code === "D") return "is-d";
  return "is-m";
}

export function WorkspaceSidebar({
  open,
  activeTab,
  paneId,
  onTabChange,
  onClose,
  onOpenFile,
  onOpenChangeDiff,
}: WorkspaceSidebarProps) {
  const [treeCache, setTreeCache] = useState<Record<string, FsTreeEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const [hasSearched, setHasSearched] = useState(false);
  const [searchGroups, setSearchGroups] = useState<FsSearchFileGroup[]>([]);
  const [searching, setSearching] = useState(false);
  const [changes, setChanges] = useState<FsGitChange[]>([]);
  const [error, setError] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const activePaneRef = useRef(paneId);
  activePaneRef.current = paneId;
  const searchSeqRef = useRef(0);

  const loadDir = useCallback(async (subPath: string): Promise<void> => {
    const targetPane = paneId;
    if (!targetPane) return;
    setError(null);
    try {
      const res = await fetchFsTree(targetPane, subPath);
      if (activePaneRef.current !== targetPane) return;
      setTreeCache((prev) => ({ ...prev, [subPath]: res.entries }));
    } catch (err) {
      if (activePaneRef.current === targetPane) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [paneId]);

  const loadChanges = useCallback(async (): Promise<void> => {
    const targetPane = paneId;
    if (!targetPane) return;
    setError(null);
    try {
      const res = await fetchFsChanges(targetPane);
      if (activePaneRef.current !== targetPane) return;
      setChanges(res.changes);
    } catch (err) {
      if (activePaneRef.current === targetPane) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [paneId]);

  useEffect(() => {
    setTreeCache({});
    setExpanded({});
    setSearchGroups([]);
    setHasSearched(false);
    setChanges([]);
    setError(null);
  }, [paneId]);

  useEffect(() => {
    if (!open || !paneId) return;
    if (activeTab === "explorer") {
      void loadDir("");
    } else if (activeTab === "changes") {
      void loadChanges();
    } else if (activeTab === "search") {
      const focusTimer = setTimeout(() => searchInputRef.current?.focus(), 0);
      return () => clearTimeout(focusTimer);
    }
  }, [open, paneId, activeTab, loadDir, loadChanges]);

  const refreshExplorer = (): void => {
    const openDirs = ["", ...Object.keys(expanded).filter((k) => expanded[k])];
    for (const dir of openDirs) {
      void loadDir(dir);
    }
  };

  const runSearch = async (q: string): Promise<void> => {
    const targetPane = paneId;
    if (!targetPane || !q.trim()) {
      setSearchGroups([]);
      setHasSearched(false);
      return;
    }
    const seq = ++searchSeqRef.current;
    setSearching(true);
    setError(null);
    try {
      const res = await fetchFsSearch(targetPane, q);
      if (activePaneRef.current !== targetPane || searchSeqRef.current !== seq) return;
      setSearchGroups(res.groups);
      setHasSearched(true);
    } catch (err) {
      if (activePaneRef.current === targetPane && searchSeqRef.current === seq) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activePaneRef.current === targetPane && searchSeqRef.current === seq) {
        setSearching(false);
      }
    }
  };

  const toggleDir = (relPath: string): void => {
    const next = !expanded[relPath];
    setExpanded((prev) => ({ ...prev, [relPath]: next }));
    if (next && !treeCache[relPath]) {
      void loadDir(relPath);
    }
  };

  const renderTree = (dirPath: string, depth: number): React.ReactNode => {
    const entries = treeCache[dirPath] ?? [];
    return entries.map((entry) => {
      const isDir = entry.kind === "dir";
      const isOpen = Boolean(expanded[entry.relativePath]);
      return (
        <div key={entry.relativePath}>
          <button
            type="button"
            className="agy-fixpack-tree-row"
            style={{ paddingLeft: 6 + depth * 14 }}
            onClick={() => {
              if (isDir) toggleDir(entry.relativePath);
              else onOpenFile(entry.relativePath);
            }}
          >
            <span className="agy-fixpack-tree-name">
              {isDir ? (isOpen ? "▾ " : "▸ ") : "  "}
              {entry.name}
            </span>
            {entry.gitStatus && (
              <span className={`agy-fixpack-git-badge ${badgeClass(entry.gitStatus)}`}>{entry.gitStatus}</span>
            )}
          </button>
          {isDir && isOpen && renderTree(entry.relativePath, depth + 1)}
        </div>
      );
    });
  };

  if (!open) return null;

  return (
    <aside className="agy-fixpack-sidebar" aria-label="Workspace sidebar">
      <div className="agy-fixpack-sidebar-head">
        <div className="agy-fixpack-tabs">
          <button type="button" className={`agy-fixpack-tab ${activeTab === "explorer" ? "is-active" : ""}`} onClick={() => onTabChange("explorer")}>
            Explorer
          </button>
          <button type="button" className={`agy-fixpack-tab ${activeTab === "search" ? "is-active" : ""}`} onClick={() => onTabChange("search")}>
            Search
          </button>
          <button type="button" className={`agy-fixpack-tab ${activeTab === "changes" ? "is-active" : ""}`} onClick={() => onTabChange("changes")}>
            Changes {changes.length > 0 ? `(${changes.length})` : ""}
          </button>
        </div>
        <button type="button" className="agy-fixpack-btn" onClick={onClose}>×</button>
      </div>

      <div className="agy-fixpack-sidebar-body">
        {!paneId && <div style={{ color: "var(--text-dim)" }}>Select a local pane to browse its workspace.</div>}
        {error && <div className="agy-fixpack-chip is-alert" style={{ marginBottom: 8 }}>{error}</div>}

        {paneId && activeTab === "explorer" && (
          <div>
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 6 }}>
              <button type="button" className="agy-fixpack-btn" onClick={refreshExplorer}>Refresh</button>
            </div>
            {renderTree("", 0)}
          </div>
        )}

        {paneId && activeTab === "search" && (
          <div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void runSearch(searchQuery);
              }}
              style={{ display: "flex", gap: 6, marginBottom: 10 }}
            >
              <input
                ref={searchInputRef}
                type="text"
                className="agy-fixpack-input"
                placeholder="Search workspace content (Alt+Shift+F)…"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setHasSearched(false);
                }}
              />
              <button type="submit" className="agy-fixpack-btn is-primary" disabled={searching}>
                {searching ? "…" : "Go"}
              </button>
            </form>
            {hasSearched && searchGroups.length === 0 && !searching && (
              <div style={{ color: "var(--text-dim)" }}>No matches.</div>
            )}
            {searchGroups.map((group) => (
              <div key={group.relativePath} className="agy-fixpack-search-group">
                <div className="agy-fixpack-search-file">
                  {group.relativePath} ({group.matches.length})
                </div>
                {group.matches.map((m, idx) => (
                  <button
                    key={`${m.line}:${m.column}:${idx}`}
                    type="button"
                    className="agy-fixpack-search-hit"
                    onClick={() => onOpenFile(group.relativePath, m.line)}
                  >
                    <span className="agy-fixpack-search-line">:{m.line}</span>
                    <span className="agy-fixpack-tree-name">{m.text}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}

        {paneId && activeTab === "changes" && (
          <div>
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 6 }}>
              <button type="button" className="agy-fixpack-btn" onClick={() => void loadChanges()}>Refresh</button>
            </div>
            {changes.length === 0 ? (
              <div style={{ color: "var(--text-dim)" }}>Working tree clean.</div>
            ) : (
              changes.map((c) => (
                <button
                  key={`${c.staged ? "S" : "W"}:${c.relativePath}`}
                  type="button"
                  className="agy-fixpack-tree-row"
                  onClick={() => onOpenChangeDiff(c)}
                >
                  <span className="agy-fixpack-tree-name">{c.relativePath}</span>
                  <span className={`agy-fixpack-git-badge ${badgeClass(c.code)}`}>
                    {c.staged ? `S:${c.code}` : c.code}
                  </span>
                </button>
              ))
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
