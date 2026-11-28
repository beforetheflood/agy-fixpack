import { useCallback, useEffect, useState } from "react";
import { LOCAL_MACHINE } from "../../../shared/machines.ts";
import type { HerdrPane } from "../../../shared/protocol.ts";
import type { RepoDiffTarget } from "../../../src/lib/repoDiff.ts";
import { isRecordingShortcut } from "../../../src/lib/shortcuts.ts";
import type { FsGitChange } from "../shared/types.ts";
import { ConfigModal } from "./ConfigModal.tsx";
import { ContextControlBar } from "./ContextControlBar.tsx";
import { QuickOpenModal } from "./QuickOpenModal.tsx";
import { WorkspaceSidebar, type SidebarTab } from "./WorkspaceSidebar.tsx";
import "./agy-fixpack.css";

interface OpenFilePreview {
  path: string;
  paneId: string | null;
  machineId: string;
  presentation?: "panel" | "popup";
}

export interface AgyFixpackHostProps {
  selectedPane: HerdrPane | null;
  selectedMachineId: string;
  openFile: (preview: OpenFilePreview, replace?: boolean) => void;
  openDiff: (target: RepoDiffTarget) => void;
}

function isEditableOrTerminalTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(".xterm, .xterm-helper-textarea")) return true;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
    return true;
  }
  return Boolean(target.closest("[contenteditable='true'], [contenteditable='']"));
}

/**
 * Single unified mount point in Ovis `src/App.tsx`.
 * - Strictly scoped to `selectedMachineId === LOCAL_MACHINE` AND `selectedPane?.agent === "agy"`
 *   so non-agy panes (Claude Code, Codex, OpenCode, Pi, shells) and remote PCs are 100% unaffected.
 * - Uses non-colliding shortcuts:
 *   - Alt+P: Quick Open fuzzy file finder -> opens whole file in native Ovis FileViewer
 *   - Alt+Shift+F: Workspace full-text search -> opens whole file at `:line`
 *   - Alt+Shift+E: Toggle Explorer sidebar
 */
export function AgyFixpackHost({ selectedPane, selectedMachineId, openFile, openDiff }: AgyFixpackHostProps) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>("explorer");
  const [quickOpen, setQuickOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);

  const isLocalAgy = selectedMachineId === LOCAL_MACHINE && selectedPane?.agent === "agy";
  const paneId = isLocalAgy ? selectedPane.pane_id : null;
  const cwd = isLocalAgy ? (selectedPane.foreground_cwd ?? selectedPane.cwd ?? null) : null;

  useEffect(() => {
    if (!isLocalAgy) {
      setSidebarOpen(false);
      setQuickOpen(false);
      setConfigOpen(false);
    }
  }, [isLocalAgy]);

  const handleOpenFile = useCallback(
    (relativePath: string, line?: number) => {
      if (!paneId) return;
      const target = line && line >= 1 ? `${relativePath}:${line}` : relativePath;
      if (window.matchMedia?.("(max-width: 1100px)").matches) {
        setSidebarOpen(false);
      }
      openFile({ path: target, paneId, machineId: LOCAL_MACHINE });
    },
    [openFile, paneId],
  );

  const handleOpenChangeDiff = useCallback(
    (change: FsGitChange) => {
      if (!paneId) return;
      setSidebarOpen(false);
      openDiff({
        machineId: LOCAL_MACHINE,
        paneId,
        directory: cwd,
        scope: change.staged ? "staged" : "workspace",
        base: null,
        head: null,
        comparison: null,
        path: change.relativePath,
        oldPath: change.oldPath,
      });
    },
    [openDiff, paneId, cwd],
  );

  useEffect(() => {
    if (!isLocalAgy || !paneId) return;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || isRecordingShortcut()) return;
      if (!event.altKey || event.ctrlKey || event.metaKey) return;
      if (isEditableOrTerminalTarget(event.target)) return;

      const key = event.key.toLowerCase();

      if (key === "p" && !event.shiftKey) {
        event.preventDefault();
        setQuickOpen((prev) => !prev);
        return;
      }

      if (key === "f" && event.shiftKey) {
        event.preventDefault();
        setSidebarTab("search");
        setSidebarOpen(true);
        return;
      }

      if (key === "e" && event.shiftKey) {
        event.preventDefault();
        setSidebarOpen((prev) => (prev && sidebarTab === "explorer" ? false : true));
        setSidebarTab("explorer");
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isLocalAgy, paneId, sidebarTab]);

  if (!isLocalAgy || !paneId) return null;

  return (
    <>
      <ContextControlBar
        paneId={paneId}
        agent={selectedPane.agent}
        onOpenConfig={() => setConfigOpen(true)}
        onToggleSidebar={() => {
          setSidebarTab("explorer");
          setSidebarOpen((prev) => !prev);
        }}
        onOpenQuickOpen={() => setQuickOpen(true)}
      />

      <WorkspaceSidebar
        open={sidebarOpen}
        activeTab={sidebarTab}
        paneId={paneId}
        onTabChange={setSidebarTab}
        onClose={() => setSidebarOpen(false)}
        onOpenFile={handleOpenFile}
        onOpenChangeDiff={handleOpenChangeDiff}
      />

      <QuickOpenModal
        open={quickOpen}
        paneId={paneId}
        onClose={() => setQuickOpen(false)}
        onSelectFile={(rel) => handleOpenFile(rel)}
      />

      <ConfigModal open={configOpen} projectDir={cwd ?? undefined} onClose={() => setConfigOpen(false)} />
    </>
  );
}
