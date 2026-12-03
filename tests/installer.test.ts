import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_MODULE_SELECTIONS, type ModuleSelections } from "../src/shared/types.ts";
import { agySettingsFilePath } from "../src/core/agy-binding.ts";
import { AgyFixpackState } from "../src/core/state.ts";
import { detectCliLang, tr } from "../src/cli/i18n.ts";
import {
  applyModuleSelections,
  configureFeature,
  FEATURE_IDS,
  getEffectiveSelections,
  installSingleFeature,
  listFeaturesStatus,
  normalizeModuleSelections,
  readInstalledManifest,
  TIER1_FEATURE_IDS,
  TIER2_FEATURE_IDS,
  uninstallAll,
  uninstallSingleFeature,
  validateModuleSelections,
} from "../src/cli/installer.ts";
import {
  auditTurn0PrefixBudget,
  checkVolatileHookTaint,
  computeCacheSurvivalHistogram,
  estimateTokensCjkAware,
  runDoctor,
  runDoctorAsync,
  scanCustomAgents1890,
} from "../src/cli/doctor.ts";
import { FENCE_END, FENCE_START, renderManagedRulesContent } from "../src/cli/rules-templates.ts";

describe("i18n: CLI language auto-detection", () => {
  it("detects zh vs en from flags, AGY_FIXPACK_LANG, and POSIX LC_ALL/LANG", () => {
    expect(detectCliLang(["--lang", "zh"], { LANG: "en_US.UTF-8" })).toBe("zh");
    expect(detectCliLang(["--lang=en"], { AGY_FIXPACK_LANG: "zh_CN" })).toBe("en");
    expect(detectCliLang([], { AGY_FIXPACK_LANG: "zh-CN", LANG: "en_US.UTF-8" })).toBe("zh");
    expect(detectCliLang([], { LC_ALL: "zh_CN.UTF-8" })).toBe("zh");
    expect(detectCliLang([], { LANG: "en_US.UTF-8" })).toBe("en");
    expect(tr("zh", "Hello", "你好")).toBe("你好");
    expect(tr("en", "Hello", "你好")).toBe("Hello");
  });
});

describe("installer: 2-tier 10-feature lifecycle, statusLine backup/restore, agy-shim, narrateProgress & 100k-450k cap", () => {
  it("installs hooks + statusLine preserving user settings, cleans legacy agy-next rules/hooks, and restores everything on uninstall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-inst-"));
    const home = join(dir, "home");
    const stateDir = join(dir, "state");
    const projectDir = join(dir, "project");
    const shimDir = join(dir, "shim");
    try {
      mkdirSync(join(home, ".gemini", "config", "rules"), { recursive: true });
      mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      mkdirSync(projectDir, { recursive: true });

      const settingsPath = agySettingsFilePath(home);
      writeFileSync(
        settingsPath,
        JSON.stringify(
          {
            verbosity: "quiet",
            showThinking: false,
            statusLine: { type: "command", command: "echo my-prev-status" },
          },
          null,
          2,
        ),
      );

      const hooksPath = join(home, ".gemini", "config", "hooks.json");
      writeFileSync(
        hooksPath,
        JSON.stringify(
          {
            "my-custom-lint": {
              PostToolUse: [{ matcher: "edit_file", hooks: [{ type: "command", command: "echo ok", timeout: 10 }] }],
            },
            "agy-next-session-start": {
              SessionStart: [{ type: "command", command: "echo legacy", timeout: 5 }],
            },
          },
          null,
          2,
        ),
      );
      const legacyGlobalRule = join(home, ".gemini", "config", "rules", "agy-next.md");
      writeFileSync(legacyGlobalRule, "# Legacy rule\n");

      const agentsMd = join(projectDir, "AGENTS.md");
      writeFileSync(
        agentsMd,
        "# My Existing Repo Rules\nDo not delete this line.\n\n<!-- agy-next:rules:start -->\n# Old\n<!-- agy-next:rules:end -->\n",
      );

      const store = new AgyFixpackState(stateDir);
      const selections: ModuleSelections = {
        ...structuredClone(DEFAULT_MODULE_SELECTIONS),
        moduleB: "builtin-output-cap",
        moduleC: {
          target: "fenced-agents-md",
          fastIo: true,
          unattendedDiscipline: true,
          narrateProgress: true,
        },
        moduleD: "smart-pretooluse-gate",
        moduleE: { stopTestGate: true, safetyMonitor: true },
        statusline: { enabled: true, preset: "full", stackWithDefault: true },
        agyShim: true,
      };

      const res = applyModuleSelections({ selections, preset: "custom", home, stateDir, projectDir, store, shimDir });
      expect(res.ok).toBe(true);
      expect(readInstalledManifest(stateDir)?.installedHookKeys.length).toBe(5);
      expect(res.manifest?.statusLineInstalled).toBe(true);
      expect(existsSync(legacyGlobalRule)).toBe(false);

      // Verify settings.json preserved verbosity/showThinking and backed up prior statusLine
      const settingsAfterInstall = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      expect(settingsAfterInstall["verbosity"]).toBe("quiet");
      expect(settingsAfterInstall["showThinking"]).toBe(false);
      expect(JSON.stringify(settingsAfterInstall["statusLine"])).toContain("agy-statusline.mjs");

      const hooksObj = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, Record<string, unknown[]>>;
      expect(hooksObj["my-custom-lint"]).toBeDefined();
      expect(hooksObj["agy-next-session-start"]).toBeUndefined();
      expect(Array.isArray(hooksObj["agy-fixpack-session-start"]?.["SessionStart"])).toBe(true);
      expect(Array.isArray(hooksObj["agy-fixpack-auto-approve"]?.["PreToolUse"])).toBe(true);

      const mergedAgents = readFileSync(agentsMd, "utf8");
      expect(mergedAgents).toContain("Do not delete this line.");
      expect(mergedAgents).not.toContain("agy-next:rules:start");
      expect(mergedAgents).toContain(FENCE_START);
      expect(mergedAgents).toContain("Progress Narration");
      expect(mergedAgents).toContain(FENCE_END);

      const doc = await runDoctorAsync({ home, projectDir, stateDir, shimDir, env: { PATH: shimDir } });
      expect(doc.statusline.installed).toBe(true);
      expect(doc.statusline.preset).toBe("full");
      expect(doc.agyShim.installed).toBe(true);
      expect(doc.agyShim.precedesRealAgyOnPath).toBe(true);

      const unRes = uninstallAll({ home, stateDir, projectDir, shimDir });
      expect(unRes.removedManifest).toBe(true);
      expect(unRes.statusLineRestored).toBe(true);
      expect(unRes.shimRemoved).toBe(true);
      expect(readInstalledManifest(stateDir)).toBeNull();

      // Prior statusLine, verbosity & showThinking preserved verbatim
      const settingsAfterUninstall = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      expect(settingsAfterUninstall["verbosity"]).toBe("quiet");
      expect(settingsAfterUninstall["showThinking"]).toBe(false);
      expect(settingsAfterUninstall["statusLine"]).toEqual({ type: "command", command: "echo my-prev-status" });

      const hooksAfter = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
      expect(hooksAfter["my-custom-lint"]).toBeDefined();
      expect(Object.keys(hooksAfter).filter((k) => k.startsWith("agy-fixpack-") || k.startsWith("agy-next-"))).toEqual([]);

      const agentsAfter = readFileSync(agentsMd, "utf8");
      expect(agentsAfter).toContain("Do not delete this line.");
      expect(agentsAfter).not.toContain(FENCE_START);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("supports per-feature install, configure, and uninstall independently across all 10 features + validates 100k-450k contextCap", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-feat-"));
    const home = join(dir, "home");
    const stateDir = join(dir, "state");
    const projectDir = join(dir, "project");
    const shimDir = join(dir, "shim");
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      const opts = { home, stateDir, projectDir, shimDir };

      expect(FEATURE_IDS.length).toBe(10);
      expect(TIER1_FEATURE_IDS.length).toBe(6);
      expect(TIER2_FEATURE_IDS.length).toBe(4);
      expect(listFeaturesStatus(opts).map((f) => f.id)).toEqual([...FEATURE_IDS]);

      // Statusline config
      const sl1 = installSingleFeature("statusline", opts);
      expect(sl1.ok).toBe(true);
      expect(sl1.feature?.installed).toBe(true);
      const sl2 = configureFeature(
        "statusline",
        { preset: "compact", stackWithDefault: "true", showDailyStats: "true", showQuota: "false", showTier2Status: "true" },
        opts,
      );
      expect(sl2.ok).toBe(true);
      expect(sl2.feature?.config["preset"]).toBe("compact");
      // TPS was removed (agy gives no request timing, and output_tokens include hidden thinking).
      expect(configureFeature("statusline", { showTps: "false" }, opts).ok).toBe(false);
      expect(sl2.feature?.config["showQuota"]).toBe(false);

      // Output filter
      const r1 = installSingleFeature("output-filter", opts);
      expect(r1.ok).toBe(true);
      expect(r1.hooks.outputFilterInstalled).toBe(true);
      const r2 = configureFeature("output-filter", { capBytes: "6400" }, opts);
      expect(r2.ok).toBe(true);
      expect(r2.feature?.config["capBytes"]).toBe(6400);

      // Compaction 30k-450k validation
      const badLow = configureFeature("compaction", { contextCap: "29999" }, opts);
      expect(badLow.ok).toBe(false);
      expect(badLow.errors[0]).toContain("30,000");
      expect(configureFeature("compaction", { contextCap: "40000" }, opts).ok).toBe(true);

      const badHigh = configureFeature("compaction", { contextCap: "450001" }, opts);
      expect(badHigh.ok).toBe(false);
      expect(badHigh.errors[0]).toContain("450,000");

      const goodCap = configureFeature("compaction", { contextCap: "250000" }, opts);
      expect(goodCap.ok).toBe(true);
      expect(goodCap.feature?.config["contextCap"]).toBe(250_000);

      // Rules narrateProgress toggle
      const rulesOn = installSingleFeature("rules", opts);
      expect(rulesOn.ok).toBe(true);
      const rulesOff = configureFeature("rules", { narrateProgress: "false" }, opts);
      expect(rulesOff.ok).toBe(true);
      expect(rulesOff.feature?.config["narrateProgress"]).toBe(false);

      // agy-shim install & uninstall
      const shimOn = installSingleFeature("agy-shim", opts);
      expect(shimOn.ok).toBe(true);
      expect(shimOn.feature?.installed).toBe(true);
      const shimOff = uninstallSingleFeature("agy-shim", opts);
      expect(shimOff.ok).toBe(true);
      expect(shimOff.feature?.installed).toBe(false);

      // Keepalive config
      const r3 = configureFeature("keepalive", { enabled: "true", intervalsSec: "195,120", maxPingsPerIdle: "3" }, opts);
      expect(r3.ok).toBe(true);
      expect(r3.feature?.enabled).toBe(true);

      const r4 = uninstallSingleFeature("output-filter", opts);
      expect(r4.ok).toBe(true);
      expect(r4.hooks.outputFilterInstalled).toBe(false);
      expect(listFeaturesStatus(opts).find((f) => f.id === "keepalive")?.enabled).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates legacy moduleB 'context-mode' manifests to 'builtin-output-cap' and defaults narrateProgress to true", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-legacy-"));
    const stateDir = join(dir, "state");
    try {
      const normalized = normalizeModuleSelections({
        ...structuredClone(DEFAULT_MODULE_SELECTIONS),
        moduleB: "context-mode",
      });
      expect(normalized.moduleB).toBe("builtin-output-cap");

      mkdirSync(join(stateDir, "agy-next"), { recursive: true });
      writeFileSync(
        join(stateDir, "agy-next", "installed-manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          pluginVersion: "0.1.0",
          installedAt: "2026-11-28T00:00:00Z",
          updatedAt: "2026-11-28T00:00:00Z",
          preset: "unattended",
          selections: {
            ...structuredClone(DEFAULT_MODULE_SELECTIONS),
            moduleB: "context-mode",
          },
          hooksFilePath: "/fake/hooks.json",
          installedHookKeys: [],
          rulesFilePath: null,
          rulesMode: null,
          rulesChecksum: null,
          externalIntegrations: [],
        }),
      );
      expect(getEffectiveSelections(stateDir).moduleB).toBe("builtin-output-cap");
      expect(getEffectiveSelections(stateDir).moduleC.narrateProgress).toBe(true);

      const errs = validateModuleSelections({
        ...structuredClone(DEFAULT_MODULE_SELECTIONS),
        moduleB: "context-mode",
      });
      expect(errs.some((e) => e.includes("Module B"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders concise CLI-native Module C rules including narrateProgress without banning rg", () => {
    const withNarrate = renderManagedRulesContent({
      target: "global-rule",
      fastIo: true,
      unattendedDiscipline: true,
      narrateProgress: true,
    });
    expect(withNarrate).toContain("edit_file");
    expect(withNarrate).toContain(">150k");
    expect(withNarrate).toContain("Progress Narration");
    expect(withNarrate).not.toMatch(/\bnever use rg\b|\bban rg\b|\bgrep -rn\b/i);

    const withoutNarrate = renderManagedRulesContent({
      target: "global-rule",
      fastIo: true,
      unattendedDiscipline: false,
      narrateProgress: false,
    });
    expect(withoutNarrate).not.toContain("Progress Narration");
  });
});

describe("doctor: #1890 custom-agent check, CJK Turn-0 prefix audit, volatile hook taint & passive cache histogram", () => {
  it("detects #1890 custom *.md agents across gemini/agents/project scopes", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-doc-1890-"));
    const home = join(dir, "home");
    const projectDir = join(dir, "project");
    try {
      expect(scanCustomAgents1890(home, projectDir).findings).toEqual([]);
      mkdirSync(join(home, ".gemini", "agents"), { recursive: true });
      mkdirSync(join(home, ".agents", "agents", "nested"), { recursive: true });
      mkdirSync(join(projectDir, ".agents", "agents"), { recursive: true });
      writeFileSync(join(home, ".gemini", "agents", "reviewer.md"), "# custom\n");
      writeFileSync(join(home, ".agents", "agents", "nested", "coder.md"), "# custom\n");
      writeFileSync(join(projectDir, ".agents", "agents", "planner.md"), "# custom\n");

      const res = scanCustomAgents1890(home, projectDir);
      expect(res.findings.length).toBe(3);
      expect(res.warning).toContain("#1890");
      expect(res.warning).toContain("4x");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags volatile Date.now/new Date/randomUUID/$(date) in SessionStart/PreInvocation stdout paths without false-positiving on agy-fixpack hooks", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-doc-taint-"));
    const home = join(dir, "home");
    const stateDir = join(dir, "state");
    const projectDir = join(dir, "project");
    try {
      mkdirSync(join(home, ".gemini", "config"), { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      const store = new AgyFixpackState(stateDir);

      applyModuleSelections({
        selections: structuredClone(DEFAULT_MODULE_SELECTIONS),
        preset: "unattended",
        home,
        stateDir,
        projectDir,
        store,
      });
      expect(checkVolatileHookTaint(home, projectDir).findings).toEqual([]);

      const badScript = join(dir, "bad-session-start.mjs");
      writeFileSync(
        badScript,
        `import { randomUUID } from "node:crypto";\nconsole.log(JSON.stringify({ systemMessage: Date.now() + ":" + new Date().toISOString() + ":" + randomUUID() }));\n`,
      );
      const hooksPath = join(home, ".gemini", "config", "hooks.json");
      const hooksObj = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
      hooksObj["user-tainted-session"] = {
        SessionStart: [{ type: "command", command: `node "${badScript}"`, timeout: 5 }],
      };
      hooksObj["user-tainted-inline"] = {
        PreInvocation: [{ type: "command", command: "sh -c 'echo $(date)'", timeout: 5 }],
      };
      writeFileSync(hooksPath, JSON.stringify(hooksObj, null, 2));

      const tainted = checkVolatileHookTaint(home, projectDir);
      expect(tainted.findings.length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("audits Turn-0 prefix budget with CJK-aware 0.25/1.25 token math, computes privacy-safe cache-survival histogram, and checks CLI routing", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-doc-hist-"));
    const home = join(dir, "home");
    const stateDir = join(dir, "state");
    const projectDir = join(dir, "project");
    try {
      expect(estimateTokensCjkAware("abcd").estimatedTokens).toBe(1);
      expect(estimateTokensCjkAware("你好世界").estimatedTokens).toBe(5);

      mkdirSync(join(home, ".gemini", "config", "rules"), { recursive: true });
      mkdirSync(join(projectDir, ".agents", "rules"), { recursive: true });
      writeFileSync(join(home, ".gemini", "config", "rules", "user.md"), "hello world\n");
      writeFileSync(join(projectDir, ".agents", "rules", "cjk.md"), "测试规则\n");

      const budget = auditTurn0PrefixBudget(home, projectDir);
      expect(budget.hookTurn0Tokens).toBe(0);
      expect(budget.totalCjkChars).toBe(4);

      const logDir = join(home, ".gemini", "antigravity-cli", "brain", "sess-1", ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      const t0 = Date.parse("2026-11-28T10:00:00Z");
      const row = (offsetSec: number, input: number, cacheRead: number, secretText: string) =>
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: new Date(t0 + offsetSec * 1000).toISOString(),
          content: secretText,
          input_tokens: input,
          cache_read_tokens: cacheRead,
        });
      writeFileSync(
        join(logDir, "transcript_full.jsonl"),
        [
          row(0, 10_000, 0, "SECRET_A"),
          row(30, 1_000, 9_000, "SECRET_B"),
          row(210, 9_000, 1_000, "SECRET_C"),
        ].join("\n") + "\n",
      );

      const hist = computeCacheSurvivalHistogram(home);
      expect(hist.totalTransitions).toBe(2);
      expect(hist.totalSurvived).toBe(1);

      const report = runDoctor({ home, projectDir, stateDir });
      expect(JSON.stringify(report)).not.toContain("SECRET_");

      const binPath = resolve(import.meta.dir, "..", "bin", "agy-fixpack.ts");
      const cli = spawnSync(
        process.execPath,
        ["run", binPath, "feature", "list", "--home", home, "--state-dir", stateDir, "--lang", "zh", "--json"],
        { encoding: "utf8" },
      );
      expect(cli.status).toBe(0);
      const parsed = JSON.parse(cli.stdout) as { ok: boolean; features: Array<{ id: string }> };
      expect(parsed.ok).toBe(true);
      expect(parsed.features.length).toBe(10);

      // Verify `agy-fixpack agy --help --version --lang zh` forwards raw args verbatim without intercepting
      const mockAgy = join(dir, process.platform === "win32" ? "mock-agy.cmd" : "mock-agy");
      writeFileSync(
        mockAgy,
        process.platform === "win32"
          ? "@echo off\r\necho MOCK_AGY_ARGS:%~1 %~2 %~3 %~4\r\n" // %~N strips the quotes cmd.exe passes through
          : "#!/bin/sh\necho \"MOCK_AGY_ARGS:$*\"\n",
        { mode: 0o755 },
      );
      const fwd = spawnSync(
        process.execPath,
        ["run", binPath, "agy", "--help", "--version", "--lang", "zh"],
        {
          encoding: "utf8",
          env: { ...process.env, AGY_FIXPACK_REAL_AGY: mockAgy },
        },
      );
      expect(fwd.status).toBe(0);
      expect(fwd.stdout).toContain("MOCK_AGY_ARGS:--help --version --lang zh");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("restores pre-existing hooks.json, settings.json, and AGENTS.md byte-for-byte on uninstall (preserving compact JSON & CRLF)", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-byte-exact-"));
    const home = join(dir, "home");
    const stateDir = join(dir, "state");
    const projectDir = join(dir, "project");
    const shimDir = join(dir, "shim");
    try {
      mkdirSync(join(home, ".gemini", "config"), { recursive: true });
      mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      mkdirSync(projectDir, { recursive: true });

      const hooksPath = join(home, ".gemini", "config", "hooks.json");
      const settingsPath = agySettingsFilePath(home);
      const agentsPath = join(projectDir, "AGENTS.md");

      const origHooks = '{"my-custom-hook":{"PreToolUse":[]}}\r\n';
      const origSettings = '{"verbosity":"medium","statusLine":{"type":"command","command":"echo USER_CUSTOM_SL"}}\r\n';
      const origAgents = "# User Custom Rules\r\nKeep exact bytes.\r\n";

      writeFileSync(hooksPath, origHooks, "utf8");
      writeFileSync(settingsPath, origSettings, "utf8");
      writeFileSync(agentsPath, origAgents, "utf8");

      const store = new AgyFixpackState(stateDir);
      const selections: ModuleSelections = {
        ...structuredClone(DEFAULT_MODULE_SELECTIONS),
        moduleB: "builtin-output-cap",
        moduleC: {
          target: "fenced-agents-md",
          fastIo: true,
          unattendedDiscipline: true,
          narrateProgress: true,
        },
        moduleD: "smart-pretooluse-gate",
        statusline: { enabled: true, preset: "balanced", stackWithDefault: false },
        agyShim: true,
      };

      const ins = applyModuleSelections({ selections, preset: "unattended", home, stateDir, projectDir, store, shimDir });
      expect(ins.ok).toBe(true);

      const un = uninstallAll({ home, stateDir, projectDir, store, shimDir });
      expect(un.statusLineRestored).toBe(true);
      expect(readFileSync(hooksPath, "utf8")).toBe(origHooks);
      expect(readFileSync(settingsPath, "utf8")).toBe(origSettings);
      expect(readFileSync(agentsPath, "utf8")).toBe(origAgents);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
