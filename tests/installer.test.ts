import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_MODULE_SELECTIONS, type ModuleSelections } from "../src/shared/types.ts";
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

describe("installer: hooks.json, isolated/fenced rules, legacy agy-next cleanup & per-feature lifecycle", () => {
  it("installs valid Antigravity hooks.json preserving user hooks, cleans legacy agy-next rules/hooks, and uninstalls cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-inst-"));
    const home = join(dir, "home");
    const stateDir = join(dir, "state");
    const projectDir = join(dir, "project");
    try {
      mkdirSync(join(home, ".gemini", "config", "rules"), { recursive: true });
      mkdirSync(projectDir, { recursive: true });

      // Pre-existing user hook + legacy agy-next hook & rule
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
          subagentIsolation: false,
        },
        moduleD: "smart-pretooluse-gate",
        moduleE: { stopTestGate: true, safetyMonitor: true },
      };

      const res = applyModuleSelections({ selections, preset: "custom", home, stateDir, projectDir, store });
      expect(res.ok).toBe(true);
      expect(readInstalledManifest(stateDir)?.installedHookKeys.length).toBe(5);
      expect(existsSync(legacyGlobalRule)).toBe(false);

      const hooksObj = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, Record<string, unknown[]>>;
      expect(hooksObj["my-custom-lint"]).toBeDefined();
      expect(hooksObj["agy-next-session-start"]).toBeUndefined();
      expect(Array.isArray(hooksObj["agy-fixpack-session-start"]?.["SessionStart"])).toBe(true);
      expect(Array.isArray(hooksObj["agy-fixpack-auto-approve"]?.["PreToolUse"])).toBe(true);

      const mergedAgents = readFileSync(agentsMd, "utf8");
      expect(mergedAgents).toContain("Do not delete this line.");
      expect(mergedAgents).not.toContain("agy-next:rules:start");
      expect(mergedAgents).toContain(FENCE_START);
      expect(mergedAgents).toContain(FENCE_END);

      const unRes = uninstallAll({ home, stateDir, projectDir });
      expect(unRes.removedManifest).toBe(true);
      expect(readInstalledManifest(stateDir)).toBeNull();

      const hooksAfter = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
      expect(hooksAfter["my-custom-lint"]).toBeDefined();
      expect(Object.keys(hooksAfter).filter((k) => k.startsWith("agy-fixpack-") || k.startsWith("agy-next-"))).toEqual([]);

      const agentsAfter = readFileSync(agentsMd, "utf8");
      expect(agentsAfter).toContain("Do not delete this line.");
      expect(agentsAfter).not.toContain(FENCE_START);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports per-feature install, configure, and uninstall independently across all 9 features", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-feat-"));
    const home = join(dir, "home");
    const stateDir = join(dir, "state");
    const projectDir = join(dir, "project");
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      const opts = { home, stateDir, projectDir };

      expect(listFeaturesStatus(opts).map((f) => f.id)).toEqual([...FEATURE_IDS]);

      const r1 = installSingleFeature("output-filter", opts);
      expect(r1.ok).toBe(true);
      expect(r1.feature?.enabled).toBe(true);
      expect(r1.hooks.outputFilterInstalled).toBe(true);
      expect(r1.hooks.autoApproveInstalled).toBe(false);

      const r2 = configureFeature("output-filter", { capBytes: "6400" }, opts);
      expect(r2.ok).toBe(true);
      expect(r2.feature?.config["capBytes"]).toBe(6400);
      const hooksJson = readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf8");
      expect(hooksJson).toContain("--cap-bytes 6400");

      const r3 = configureFeature("keepalive", { enabled: "true", intervalsSec: "195,120", maxPingsPerIdle: "3" }, opts);
      expect(r3.ok).toBe(true);
      expect(r3.feature?.enabled).toBe(true);
      expect(r3.feature?.config["intervalsSec"]).toEqual([195, 120]);
      expect(r3.feature?.config["maxPingsPerIdle"]).toBe(3);

      const r4 = uninstallSingleFeature("output-filter", opts);
      expect(r4.ok).toBe(true);
      expect(r4.hooks.outputFilterInstalled).toBe(false);
      // Keepalive remains untouched
      expect(listFeaturesStatus(opts).find((f) => f.id === "keepalive")?.enabled).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates legacy moduleB 'context-mode' manifests to 'builtin-output-cap'", () => {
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

      const errs = validateModuleSelections({
        ...structuredClone(DEFAULT_MODULE_SELECTIONS),
        moduleB: "context-mode",
      });
      expect(errs.some((e) => e.includes("Module B"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders concise CLI-native Module C rules without banning rg", () => {
    const rendered = renderManagedRulesContent({
      target: "global-rule",
      fastIo: true,
      unattendedDiscipline: true,
      subagentIsolation: true,
    });
    expect(rendered).toContain("edit_file");
    expect(rendered).toContain(">150k");
    expect(rendered).toContain("invoke_subagent");
    expect(rendered).toContain("#1890");
    expect(rendered).not.toMatch(/\bnever use rg\b|\bban rg\b|\bgrep -rn\b/i);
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

  it("audits Turn-0 prefix budget with CJK-aware 0.25/1.25 token math and computes privacy-safe cache-survival histogram", () => {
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
      const cli = spawnSync(process.execPath, ["run", binPath, "feature", "list", "--home", home, "--state-dir", stateDir, "--lang", "zh", "--json"], {
        encoding: "utf8",
      });
      expect(cli.status).toBe(0);
      expect(JSON.parse(cli.stdout).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
