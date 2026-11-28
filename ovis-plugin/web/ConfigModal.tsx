import { useEffect, useState } from "react";
import { usePhoneSheetBack } from "../../../src/lib/sheetHistory.ts";
import {
  DEFAULT_AGY_FIXPACK_CONFIG,
  DEFAULT_MODULE_SELECTIONS,
  type AgyFixpackConfig,
  type ModuleBChoice,
  type ModuleDChoice,
  type ModuleSelections,
  type RulesTargetChoice,
} from "../shared/types.ts";
import {
  applyModulesState,
  fetchConfig,
  fetchModulesState,
  saveConfig,
  uninstallModulesState,
} from "./api.ts";

interface ConfigModalProps {
  open: boolean;
  projectDir?: string;
  onClose: () => void;
}

const PRESET_MINIMAL: ModuleSelections = {
  moduleA: {
    contextCompaction400k: true,
    summarizerMode: "in-session-cached",
    summarizerModel: "Gemini 4 Hydrogen (Medium)",
    subagentBudgetGuard: true,
    keepaliveCacheWarm: false,
  },
  moduleB: "none",
  moduleC: { target: "global-rule", fastIo: true, unattendedDiscipline: false, subagentIsolation: false },
  moduleD: "unchanged",
  moduleE: { stopTestGate: false, safetyMonitor: false },
};

const PRESET_UNATTENDED: ModuleSelections = {
  moduleA: {
    contextCompaction400k: true,
    summarizerMode: "in-session-cached",
    summarizerModel: "Gemini 4 Hydrogen (Medium)",
    subagentBudgetGuard: true,
    keepaliveCacheWarm: true,
  },
  moduleB: "builtin-output-cap",
  moduleC: { target: "global-rule", fastIo: true, unattendedDiscipline: true, subagentIsolation: false },
  moduleD: "smart-pretooluse-gate",
  moduleE: { stopTestGate: false, safetyMonitor: true },
};

export function ConfigModal({ open, projectDir, onClose }: ConfigModalProps) {
  const [config, setConfig] = useState<AgyFixpackConfig>(DEFAULT_AGY_FIXPACK_CONFIG);
  const [selections, setSelections] = useState<ModuleSelections>(DEFAULT_MODULE_SELECTIONS);
  const [preset, setPreset] = useState<"minimal" | "unattended" | "custom">("custom");
  const [tab, setTab] = useState<"modules" | "runtime">("modules");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [capDraft, setCapDraft] = useState(String(DEFAULT_AGY_FIXPACK_CONFIG.contextCap));
  const [leadDraft, setLeadDraft] = useState(String(DEFAULT_AGY_FIXPACK_CONFIG.precomputeLead));
  const [roiDraft, setRoiDraft] = useState(String(DEFAULT_AGY_FIXPACK_CONFIG.keepalive.minTokensRoi));
  const [maxPingsDraft, setMaxPingsDraft] = useState(String(DEFAULT_AGY_FIXPACK_CONFIG.keepalive.maxPingsPerIdle));
  const [intervalsDraft, setIntervalsDraft] = useState(DEFAULT_AGY_FIXPACK_CONFIG.keepalive.intervalsSec.join(", "));

  usePhoneSheetBack(onClose, open);

  useEffect(() => {
    if (!open) return;
    setStatusMsg(null);
    const onEsc = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onEsc);

    let alive = true;
    void Promise.all([fetchConfig(), fetchModulesState()])
      .then(([cfgRes, modRes]) => {
        if (!alive) return;
        setConfig(cfgRes.config);
        setCapDraft(String(cfgRes.config.contextCap));
        setLeadDraft(String(cfgRes.config.precomputeLead));
        setRoiDraft(String(cfgRes.config.keepalive.minTokensRoi));
        setMaxPingsDraft(String(cfgRes.config.keepalive.maxPingsPerIdle));
        setIntervalsDraft(cfgRes.config.keepalive.intervalsSec.join(", "));
        setSelections({
          ...DEFAULT_MODULE_SELECTIONS,
          ...modRes.selections,
          moduleA: { ...DEFAULT_MODULE_SELECTIONS.moduleA, ...modRes.selections?.moduleA },
          moduleC: { ...DEFAULT_MODULE_SELECTIONS.moduleC, ...modRes.selections?.moduleC },
          moduleE: { ...DEFAULT_MODULE_SELECTIONS.moduleE, ...modRes.selections?.moduleE },
        });
        setPreset(modRes.manifest?.preset ?? "custom");
      })
      .catch((err) => {
        if (alive) setStatusMsg(err instanceof Error ? err.message : String(err));
      });
    return () => {
      alive = false;
      window.removeEventListener("keydown", onEsc);
    };
  }, [open, onClose]);

  if (!open) return null;

  const parseIntOrFallback = (raw: string, fallback: number): number => {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    return Number.isFinite(n) ? Math.floor(n) : fallback;
  };

  const handleSaveConfig = async (): Promise<void> => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const parsedIntervals = intervalsDraft
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n >= 30);

      const nextCfg: AgyFixpackConfig = {
        ...config,
        contextCap: parseIntOrFallback(capDraft, config.contextCap),
        precomputeLead: parseIntOrFallback(leadDraft, config.precomputeLead),
        keepalive: {
          ...config.keepalive,
          minTokensRoi: parseIntOrFallback(roiDraft, config.keepalive.minTokensRoi),
          maxPingsPerIdle: parseIntOrFallback(maxPingsDraft, config.keepalive.maxPingsPerIdle),
          intervalsSec: parsedIntervals.length > 0 ? parsedIntervals : config.keepalive.intervalsSec,
        },
      };
      const res = await saveConfig(nextCfg);
      setConfig(res.config);
      setCapDraft(String(res.config.contextCap));
      setLeadDraft(String(res.config.precomputeLead));
      setRoiDraft(String(res.config.keepalive.minTokensRoi));
      setMaxPingsDraft(String(res.config.keepalive.maxPingsPerIdle));
      setIntervalsDraft(res.config.keepalive.intervalsSec.join(", "));
      setStatusMsg("Runtime configuration saved.");
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApplyModules = async (targetPreset = preset): Promise<void> => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await applyModulesState({ selections, preset: targetPreset, projectDir });
      if (!res.ok) {
        setStatusMsg(`Validation failed: ${res.errors.join("; ")}`);
      } else {
        try {
          const fresh = await fetchConfig();
          setConfig(fresh.config);
          setCapDraft(String(fresh.config.contextCap));
          setLeadDraft(String(fresh.config.precomputeLead));
          setRoiDraft(String(fresh.config.keepalive.minTokensRoi));
          setMaxPingsDraft(String(fresh.config.keepalive.maxPingsPerIdle));
          setIntervalsDraft(fresh.config.keepalive.intervalsSec.join(", "));
        } catch {
          // Non-fatal UI refresh
        }
        setStatusMsg(
          `Applied (${targetPreset}): ${res.manifest?.installedHookKeys.length ?? 0} hooks, rules: ${res.manifest?.rulesFilePath ?? "none"}. ${res.externalHints.join(" ")}`.trim(),
        );
      }
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleUninstall = async (): Promise<void> => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await uninstallModulesState();
      setStatusMsg(`Uninstalled agy-fixpack managed hooks (${res.removedHooks.length}) and rules (${res.cleanedRulesPath ?? "none"}). Non-agy harnesses untouched.`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="agy-fixpack-scrim" onClick={onClose}>
      <div className="agy-fixpack-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="agy-fixpack configuration">
        <div className="agy-fixpack-modal-head">
          <div className="agy-fixpack-tabs">
            <button type="button" className={`agy-fixpack-tab ${tab === "modules" ? "is-active" : ""}`} onClick={() => setTab("modules")}>
              Modules & Setup (A–E)
            </button>
            <button type="button" className={`agy-fixpack-tab ${tab === "runtime" ? "is-active" : ""}`} onClick={() => setTab("runtime")}>
              400k Cap / Keepalive / Summarizer
            </button>
          </div>
          <button type="button" className="agy-fixpack-btn" onClick={onClose}>Close</button>
        </div>

        <div className="agy-fixpack-modal-body">
          {tab === "modules" ? (
            <>
              <div className="agy-fixpack-section">
                <div className="agy-fixpack-section-title">3-Tier Decoupled Architecture</div>
                <div style={{ fontSize: 12, lineHeight: 1.45, color: "var(--text-dim)" }}>
                  <div><strong>Tier 1 (Hooks + Rules):</strong> <code>agy-fixpack setup</code> / <code>feature</code> / <code>doctor</code> / <code>uninstall</code></div>
                  <div><strong>Tier 2 (Headless Daemon):</strong> <code>agy-fixpack daemon</code> (400k compaction, Keepalive, Safety Monitor)</div>
                  <div><strong>Tier 3 (Ovis Plugin):</strong> Web / Desktop / Mobile HUD, /clear splicing, Workspace Explorer, Quick Open</div>
                </div>
              </div>

              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className={`agy-fixpack-btn ${preset === "minimal" ? "is-active" : ""}`}
                  onClick={() => { setSelections(structuredClone(PRESET_MINIMAL)); setPreset("minimal"); }}
                >
                  Preset: Minimal
                </button>
                <button
                  type="button"
                  className={`agy-fixpack-btn ${preset === "unattended" ? "is-active" : ""}`}
                  onClick={() => { setSelections(structuredClone(PRESET_UNATTENDED)); setPreset("unattended"); }}
                >
                  Preset: Unattended Recommended
                </button>
              </div>

              <div className="agy-fixpack-section">
                <div className="agy-fixpack-section-title">Module A — Context & Compaction (agy only)</div>
                <label className="agy-fixpack-field-row">
                  <span>400k hard cap + 4-layer compaction</span>
                  <input
                    type="checkbox"
                    checked={selections.moduleA.contextCompaction400k}
                    onChange={(e) => { setPreset("custom"); setSelections({ ...selections, moduleA: { ...selections.moduleA, contextCompaction400k: e.target.checked } }); }}
                  />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Compaction Summarizer</span>
                  <select
                    className="agy-fixpack-input"
                    style={{ width: "auto" }}
                    value={selections.moduleA.summarizerMode}
                    onChange={(e) => {
                      setPreset("custom");
                      setSelections({
                        ...selections,
                        moduleA: { ...selections.moduleA, summarizerMode: e.target.value as ModuleSelections["moduleA"]["summarizerMode"] },
                      });
                    }}
                  >
                    <option value="in-session-cached">1. Live agy original model (cache-hit) + Hydrogen fallback</option>
                    <option value="agy-cli">2. Standalone agy CLI (Gemini 4 Hydrogen Medium)</option>
                    <option value="openai-compatible">3. Custom external OpenAI-compatible API</option>
                  </select>
                </label>
                {selections.moduleA.summarizerMode !== "openai-compatible" && (
                  <label className="agy-fixpack-field-row">
                    <span>Fallback / CLI agy Model</span>
                    <input
                      type="text"
                      className="agy-fixpack-input"
                      style={{ width: 230 }}
                      value={selections.moduleA.summarizerModel}
                      onChange={(e) => {
                        setPreset("custom");
                        setSelections({
                          ...selections,
                          moduleA: { ...selections.moduleA, summarizerModel: e.target.value },
                        });
                      }}
                    />
                  </label>
                )}
                <label className="agy-fixpack-field-row">
                  <span>Built-in Subagent PreInvocation guard (340k warn / 400k stop)</span>
                  <input
                    type="checkbox"
                    checked={selections.moduleA.subagentBudgetGuard}
                    onChange={(e) => { setPreset("custom"); setSelections({ ...selections, moduleA: { ...selections.moduleA, subagentBudgetGuard: e.target.checked } }); }}
                  />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Silent cache keep-warm (Gemini 4: 195s / Claude: 270s → 120s on miss → abort on 120s miss, ≥120k ROI, max 5×)</span>
                  <input
                    type="checkbox"
                    checked={selections.moduleA.keepaliveCacheWarm}
                    onChange={(e) => { setPreset("custom"); setSelections({ ...selections, moduleA: { ...selections.moduleA, keepaliveCacheWarm: e.target.checked } }); }}
                  />
                </label>
              </div>

              <div className="agy-fixpack-section">
                <div className="agy-fixpack-section-title">Module B — Output Filtering & Telemetry (Mutually Exclusive)</div>
                {(
                  [
                    ["none", "None (native agy tools only)"],
                    ["builtin-output-cap", "Built-in active output cap (≤7.9 KB / ≤8.8 KB inline) + audit (0 Turn-0 token cost)"],
                    ["agy-fast", "External: INK-Q/agy-fast"],
                    ["agy-dart", "External: zou172866/Antigravity-agy-dart"],
                  ] as Array<[ModuleBChoice, string]>
                ).map(([val, label]) => (
                  <label key={val} className="agy-fixpack-field-row">
                    <span>{label}</span>
                    <input
                      type="radio"
                      name="agy-fixpack-mod-b"
                      checked={selections.moduleB === val}
                      onChange={() => { setPreset("custom"); setSelections({ ...selections, moduleB: val }); }}
                    />
                  </label>
                ))}
              </div>

              <div className="agy-fixpack-section">
                <div className="agy-fixpack-section-title">Module C — Isolated Rules (never clobbers user AGENTS.md)</div>
                <label className="agy-fixpack-field-row">
                  <span>Write target</span>
                  <select
                    className="agy-fixpack-input"
                    style={{ width: "auto" }}
                    value={selections.moduleC.target}
                    onChange={(e) => { setPreset("custom"); setSelections({ ...selections, moduleC: { ...selections.moduleC, target: e.target.value as RulesTargetChoice } }); }}
                  >
                    <option value="global-rule">~/.gemini/config/rules/agy-fixpack.md (Recommended)</option>
                    <option value="project-rule">.agents/rules/agy-fixpack.md</option>
                    <option value="fenced-agents-md">Fenced block in AGENTS.md</option>
                  </select>
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Fast I/O & concise output discipline</span>
                  <input
                    type="checkbox"
                    checked={selections.moduleC.fastIo}
                    onChange={(e) => { setPreset("custom"); setSelections({ ...selections, moduleC: { ...selections.moduleC, fastIo: e.target.checked } }); }}
                  />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Unattended verification & 3-strike root-cause rule</span>
                  <input
                    type="checkbox"
                    checked={selections.moduleC.unattendedDiscipline}
                    onChange={(e) => { setPreset("custom"); setSelections({ ...selections, moduleC: { ...selections.moduleC, unattendedDiscipline: e.target.checked } }); }}
                  />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Subagent context isolation rule (&gt;50 line changes)</span>
                  <input
                    type="checkbox"
                    checked={selections.moduleC.subagentIsolation}
                    onChange={(e) => { setPreset("custom"); setSelections({ ...selections, moduleC: { ...selections.moduleC, subagentIsolation: e.target.checked } }); }}
                  />
                </label>
              </div>

              <div className="agy-fixpack-section">
                <div className="agy-fixpack-section-title">Module D — Unattended Permissions (Mutually Exclusive)</div>
                {(
                  [
                    ["unchanged", "Keep current agy permission config unchanged"],
                    ["smart-pretooluse-gate", "PreToolUse 2-layer gate (hard-deny secrets -> safe allowlist -> grey-zone ask)"],
                    ["herdr-skip-perms-blacklist", "--dangerously-skip-permissions + Layer-1 blacklist guard"],
                  ] as Array<[ModuleDChoice, string]>
                ).map(([val, label]) => (
                  <label key={val} className="agy-fixpack-field-row">
                    <span>{label}</span>
                    <input
                      type="radio"
                      name="agy-fixpack-mod-d"
                      checked={selections.moduleD === val}
                      onChange={() => { setPreset("custom"); setSelections({ ...selections, moduleD: val }); }}
                    />
                  </label>
                ))}
              </div>

              <div className="agy-fixpack-section">
                <div className="agy-fixpack-section-title">Module E — Guardrails</div>
                <label className="agy-fixpack-field-row">
                  <span>Stop hook test/continuation gate (max 3 retries + no-progress release)</span>
                  <input
                    type="checkbox"
                    checked={selections.moduleE.stopTestGate}
                    onChange={(e) => { setPreset("custom"); setSelections({ ...selections, moduleE: { ...selections.moduleE, stopTestGate: e.target.checked } }); }}
                  />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Safety Monitor (429 spike, silent burn & cloud risk detection)</span>
                  <input
                    type="checkbox"
                    checked={selections.moduleE.safetyMonitor}
                    onChange={(e) => { setPreset("custom"); setSelections({ ...selections, moduleE: { ...selections.moduleE, safetyMonitor: e.target.checked } }); }}
                  />
                </label>
              </div>

              <div style={{ display: "flex", gap: 8, justifyContent: "space-between" }}>
                <button type="button" className="agy-fixpack-btn" disabled={busy} onClick={() => void handleUninstall()}>
                  Clean Uninstall
                </button>
                <button type="button" className="agy-fixpack-btn is-primary" disabled={busy} onClick={() => void handleApplyModules(preset)}>
                  {busy ? "Applying…" : "Apply Selected Modules"}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="agy-fixpack-section">
                <div className="agy-fixpack-section-title">Context & Compaction Thresholds</div>
                <label className="agy-fixpack-field-row">
                  <span>Auto-Compact at Cap</span>
                  <input
                    type="checkbox"
                    checked={config.autoCompact}
                    onChange={(e) => setConfig({ ...config, autoCompact: e.target.checked })}
                  />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Context Cap (tokens)</span>
                  <input type="text" inputMode="numeric" className="agy-fixpack-input" style={{ width: 140 }} value={capDraft} onChange={(e) => setCapDraft(e.target.value)} />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Precompute Lead (tokens before cap)</span>
                  <input type="text" inputMode="numeric" className="agy-fixpack-input" style={{ width: 140 }} value={leadDraft} onChange={(e) => setLeadDraft(e.target.value)} />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Strategy</span>
                  <select
                    className="agy-fixpack-input"
                    style={{ width: 190 }}
                    value={config.strategy}
                    onChange={(e) => setConfig({ ...config, strategy: e.target.value as AgyFixpackConfig["strategy"] })}
                  >
                    <option value="clear-splice">/clear + 4-Layer Splice</option>
                    <option value="native-compact">Native /compact</option>
                  </select>
                </label>
              </div>

              <div className="agy-fixpack-section">
                <div className="agy-fixpack-section-title">Summarizer Backend</div>
                <label className="agy-fixpack-field-row">
                  <span>Backend</span>
                  <select
                    className="agy-fixpack-input"
                    style={{ width: 240 }}
                    value={config.summarizer.backend}
                    onChange={(e) => setConfig({ ...config, summarizer: { ...config.summarizer, backend: e.target.value as AgyFixpackConfig["summarizer"]["backend"] } })}
                  >
                    <option value="in-session-cached">Live agy original model (cache-hit)</option>
                    <option value="agy-cli">Standalone agy CLI (Hydrogen Medium)</option>
                    <option value="openai-compatible">Custom OpenAI-compatible API</option>
                  </select>
                </label>
                {config.summarizer.backend !== "openai-compatible" ? (
                  <label className="agy-fixpack-field-row">
                    <span>{config.summarizer.backend === "in-session-cached" ? "Fallback agy Model" : "agy Model"}</span>
                    <input
                      type="text"
                      className="agy-fixpack-input"
                      style={{ width: 240 }}
                      value={config.summarizer.agyModel}
                      onChange={(e) => setConfig({ ...config, summarizer: { ...config.summarizer, agyModel: e.target.value } })}
                    />
                  </label>
                ) : (
                  <>
                    <label className="agy-fixpack-field-row">
                      <span>API Base URL (https or loopback)</span>
                      <input
                        type="text"
                        className="agy-fixpack-input"
                        style={{ width: 240 }}
                        value={config.summarizer.apiBaseUrl}
                        placeholder="https://api.openai.com/v1"
                        onChange={(e) => setConfig({ ...config, summarizer: { ...config.summarizer, apiBaseUrl: e.target.value } })}
                      />
                    </label>
                    <label className="agy-fixpack-field-row">
                      <span>API Key Env Var</span>
                      <input
                        type="text"
                        className="agy-fixpack-input"
                        style={{ width: 240 }}
                        value={config.summarizer.apiKeyEnv}
                        placeholder="OPENAI_API_KEY"
                        onChange={(e) => setConfig({ ...config, summarizer: { ...config.summarizer, apiKeyEnv: e.target.value } })}
                      />
                    </label>
                    <label className="agy-fixpack-field-row">
                      <span>Model ID</span>
                      <input
                        type="text"
                        className="agy-fixpack-input"
                        style={{ width: 240 }}
                        value={config.summarizer.apiModel}
                        onChange={(e) => setConfig({ ...config, summarizer: { ...config.summarizer, apiModel: e.target.value } })}
                      />
                    </label>
                  </>
                )}
              </div>

              <div className="agy-fixpack-section">
                <div className="agy-fixpack-section-title">Keepalive Cache-Warm Schedule (Closed-Loop)</div>
                <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                  Default cadence: Gemini 4 = 195s / Claude = 270s → downgrades to 120s on miss → aborts on 120s cold miss (max 5×/idle, ≥120k ROI).
                </div>
                <label className="agy-fixpack-field-row">
                  <span>Default Enabled for agy Panes</span>
                  <input
                    type="checkbox"
                    checked={config.keepalive.enabled}
                    onChange={(e) => setConfig({ ...config, keepalive: { ...config.keepalive, enabled: e.target.checked } })}
                  />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Intervals (seconds, comma-separated)</span>
                  <input type="text" className="agy-fixpack-input" style={{ width: 160 }} value={intervalsDraft} onChange={(e) => setIntervalsDraft(e.target.value)} />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Min Tokens ROI Gate</span>
                  <input type="text" inputMode="numeric" className="agy-fixpack-input" style={{ width: 140 }} value={roiDraft} onChange={(e) => setRoiDraft(e.target.value)} />
                </label>
                <label className="agy-fixpack-field-row">
                  <span>Max Pings Per Idle Stretch</span>
                  <input type="text" inputMode="numeric" className="agy-fixpack-input" style={{ width: 140 }} value={maxPingsDraft} onChange={(e) => setMaxPingsDraft(e.target.value)} />
                </label>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="button" className="agy-fixpack-btn is-primary" disabled={busy} onClick={() => void handleSaveConfig()}>
                  {busy ? "Saving…" : "Save Runtime Settings"}
                </button>
              </div>
            </>
          )}

          {statusMsg && <div className="agy-fixpack-chip" style={{ whiteSpace: "normal", borderRadius: 8, padding: "6px 10px" }}>{statusMsg}</div>}
        </div>
      </div>
    </div>
  );
}
