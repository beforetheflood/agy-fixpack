// Compaction summaries come only from the live session. These tests cover existing installs that still carry the
// removed summarizer options, and the user-facing Idle-to-Compact option.
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgyFixpackState } from "../src/core/state.ts";
import {
  applyModuleSelections,
  configureFeature,
  listFeaturesStatus,
  manifestFilePath,
  normalizeModuleSelections,
  PRESET_SELECTIONS,
  validateModuleSelections,
} from "../src/cli/installer.ts";
import { createTuiState, fieldsForTab, TUI_FIELDS } from "../src/cli/setup-tui.ts";

const LEGACY_CONFIG = {
  contextCap: 250_000,
  precomputeLead: 60_000,
  summarizer: {
    backend: "openai-compatible",
    agyModel: "Gemini 4 Hydrogen (Medium)",
    apiBaseUrl: "http://127.0.0.1:8000/v1",
    apiKeyEnv: "SUM_KEY",
    apiModel: "fast-sum",
    timeoutMs: 90_000,
  },
  keepalive: { enabled: true, intervalsSec: [195], maxPingsPerIdle: 5, minTokensRoi: 120_000, jitterSec: 12 },
};

function legacySelections(): Record<string, unknown> {
  const sel = structuredClone(PRESET_SELECTIONS.unattended) as unknown as { moduleA: Record<string, unknown> };
  sel.moduleA["summarizerMode"] = "agy-cli";
  sel.moduleA["summarizerModel"] = "Gemini 4 Hydrogen (Medium)";
  return sel as unknown as Record<string, unknown>;
}

describe("removed summarizer options: existing config.json and manifests", () => {
  it("loads an old config.json without errors, ignores the removed fields and drops them on the next save", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-legacy-cfg-"));
    try {
      const pluginDir = join(dir, "agy-fixpack");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(join(pluginDir, "config.json"), JSON.stringify(LEGACY_CONFIG));
      const store = new AgyFixpackState(dir);
      const cfg = store.getConfig() as unknown as Record<string, unknown>;
      expect(cfg["contextCap"]).toBe(250_000);
      expect(cfg["summarizer"]).toBeUndefined();
      expect(cfg["precomputeLead"]).toBeUndefined();
      expect(cfg["summaryTimeoutMs"]).toBeUndefined();
      expect((cfg["keepalive"] as { compactOnMaxPings: boolean }).compactOnMaxPings).toBe(false);

      store.updateConfig({ contextCap: 260_000 });
      const saved = JSON.parse(readFileSync(join(pluginDir, "config.json"), "utf8"));
      expect(saved.summarizer).toBeUndefined();
      expect(saved.precomputeLead).toBeUndefined();
      expect(saved.contextCap).toBe(260_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts manifest selections that still carry summarizerMode / summarizerModel and normalizes them away", () => {
    const sel = legacySelections();
    expect(validateModuleSelections(sel)).toEqual([]);
    const normalized = normalizeModuleSelections(sel) as unknown as { moduleA: Record<string, unknown> };
    expect(normalized.moduleA["summarizerMode"]).toBeUndefined();
    expect(normalized.moduleA["summarizerModel"]).toBeUndefined();
    expect(normalized.moduleA["contextCompaction400k"]).toBe(true);
  });

  it("`feature config compaction` rejects removed keys with a clear message, and an old manifest keeps working", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-legacy-feat-"));
    try {
      const home = join(dir, "home");
      const stateDir = join(dir, "state");
      const projectDir = join(dir, "project");
      mkdirSync(home, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      const opts = { home, stateDir, projectDir, shimDir: join(dir, "shim") };
      const store = new AgyFixpackState(stateDir);
      expect(applyModuleSelections({ selections: structuredClone(PRESET_SELECTIONS.unattended), preset: "unattended", home, projectDir, stateDir, store }).ok).toBe(true);

      // Simulate an install made by an older version.
      const mf = manifestFilePath(stateDir);
      const manifest = JSON.parse(readFileSync(mf, "utf8"));
      manifest.selections = legacySelections();
      mkdirSync(dirname(mf), { recursive: true });
      writeFileSync(mf, JSON.stringify(manifest));
      writeFileSync(join(store.pluginDir, "config.json"), JSON.stringify(LEGACY_CONFIG));

      for (const key of ["summarizerMode", "summarizerModel", "summarizerApiBaseUrl", "apiKeyEnv", "precomputeLead"]) {
        const res = configureFeature("compaction", { [key]: "x" }, opts);
        expect(res.ok).toBe(false);
        expect(res.errors.join("\n")).toContain(`'${key}' is no longer supported`);
      }

      const ok = configureFeature("compaction", { contextCap: "200000" }, opts);
      expect(ok.errors).toEqual([]);
      expect(ok.ok).toBe(true);
      expect(ok.feature?.config["summarizerMode"]).toBeUndefined();
      const rewritten = JSON.parse(readFileSync(mf, "utf8"));
      expect(rewritten.selections.moduleA.summarizerMode).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Idle-to-Compact is an explicit optional setting, off by default", () => {
  it("is listed with the keepalive feature (default off) and can be turned on via feature config", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-idle-compact-"));
    try {
      const home = join(dir, "home");
      const stateDir = join(dir, "state");
      const projectDir = join(dir, "project");
      mkdirSync(home, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      const opts = { home, stateDir, projectDir, shimDir: join(dir, "shim") };

      const ka = listFeaturesStatus(opts).find((f) => f.id === "keepalive")!;
      expect(ka.config["compactOnMaxPings"]).toBe(false);
      expect(ka.summaryEn).toContain("idle-to-compact=off");
      expect(ka.summaryZh).toContain("空闲后压缩=关");

      const res = configureFeature("keepalive", { compactOnMaxPings: "true" }, opts);
      expect(res.ok).toBe(true);
      expect(res.feature?.config["compactOnMaxPings"]).toBe(true);
      expect(res.feature?.summaryEn).toContain("idle-to-compact=on");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is a setup-TUI item next to the keepalive options in both languages, and no summarizer items remain", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-idle-tui-"));
    try {
      const tier2 = fieldsForTab("tier2").map((f) => f.id);
      const idx = tier2.indexOf("keepalive.compactOnMaxPings");
      expect(idx).toBeGreaterThan(tier2.indexOf("keepalive.maxPingsPerIdle"));
      const field = TUI_FIELDS.find((f) => f.id === "keepalive.compactOnMaxPings")!;
      expect(field.kind).toBe("bool");
      expect(field.labelEn).toContain("Idle-to-Compact");
      expect(field.labelZh).toContain("空闲后压缩");
      expect(field.descEn).toContain("Off by default");
      expect(field.descZh).toContain("默认关闭");
      expect(TUI_FIELDS.some((f) => /summarizer|precompute/i.test(f.id))).toBe(false);

      const state = createTuiState("en", { home: join(dir, "home"), projectDir: dir, stateDir: join(dir, "state") });
      expect(field.getValue(state)).toBe(false);
      expect(field.setValue(state, true)).toBeNull();
      expect(state.config.keepalive.compactOnMaxPings).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
