import { useEffect, useRef, useState } from "react";
import { usePhoneSheetBack } from "../../../src/lib/sheetHistory.ts";
import { fetchFsFiles } from "./api.ts";

interface QuickOpenModalProps {
  open: boolean;
  paneId: string | null;
  onClose: () => void;
  onSelectFile: (relativePath: string) => void;
}

function gitBadgeClass(code: string | null): string {
  if (!code) return "";
  if (code === "?" || code === "A") return "is-u";
  if (code === "D") return "is-d";
  return "is-m";
}

export function QuickOpenModal({ open, paneId, onClose, onSelectFile }: QuickOpenModalProps) {
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<Array<{ path: string; relativePath: string; gitStatus: string | null }>>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const reqSeqRef = useRef(0);

  usePhoneSheetBack(onClose, open);

  useEffect(() => {
    setFiles([]);
    setSelectedIndex(0);
  }, [paneId]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelectedIndex(0);
    const focusTimer = setTimeout(() => inputRef.current?.focus(), 0);
    const onEsc = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onEsc);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener("keydown", onEsc);
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !paneId) return;
    const seq = ++reqSeqRef.current;
    const controller = new AbortController();
    setLoading(true);
    const timer = setTimeout(() => {
      void fetchFsFiles(paneId, query, controller.signal)
        .then((res) => {
          if (reqSeqRef.current !== seq) return;
          setFiles(res.files);
          setSelectedIndex(0);
        })
        .catch(() => {
          if (reqSeqRef.current === seq) setFiles([]);
        })
        .finally(() => {
          if (reqSeqRef.current === seq) setLoading(false);
        });
    }, 80);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, paneId, query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((idx) => (files.length === 0 ? 0 : (idx + 1) % files.length));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((idx) => (files.length === 0 ? 0 : (idx - 1 + files.length) % files.length));
      return;
    }
    if (e.key === "Enter" && files[selectedIndex]) {
      e.preventDefault();
      onSelectFile(files[selectedIndex]!.relativePath);
      onClose();
    }
  };

  return (
    <div className="agy-fixpack-scrim" onClick={onClose}>
      <div className="agy-fixpack-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Quick Open file">
        <div className="agy-fixpack-modal-head">
          <input
            ref={inputRef}
            type="text"
            className="agy-fixpack-input"
            placeholder="Quick Open file by path (Alt+P)…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </div>
        <div className="agy-fixpack-modal-body" style={{ maxHeight: "55dvh", gap: 4 }}>
          {!paneId ? (
            <div style={{ color: "var(--text-dim)" }}>Select a local pane with a workspace folder first.</div>
          ) : loading && files.length === 0 ? (
            <div style={{ color: "var(--text-dim)" }}>Searching workspace files…</div>
          ) : files.length === 0 ? (
            <div style={{ color: "var(--text-dim)" }}>No matching files found.</div>
          ) : (
            files.map((item, idx) => (
              <button
                key={item.relativePath}
                type="button"
                className={`agy-fixpack-quick-item ${idx === selectedIndex ? "is-selected" : ""}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => {
                  onSelectFile(item.relativePath);
                  onClose();
                }}
              >
                <span className="agy-fixpack-tree-name">{item.relativePath}</span>
                {item.gitStatus && (
                  <span className={`agy-fixpack-git-badge ${gitBadgeClass(item.gitStatus)}`}>
                    {item.gitStatus}
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
