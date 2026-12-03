// Output-filter scope: a filtered command runs outside agy's terminal sandbox, so by default only commands that never
// run workspace code are wrapped; build/test/install commands need the explicit `wrapBuildCommands` opt-in.
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error zero-dep ESM hook module
import { evaluatePreToolOutputFilter, shouldWrapCommand } from "../src/hooks/agy-output-filter.mjs";
// @ts-expect-error zero-dep ESM hook module
import { parseCliFilterArgs } from "../src/hooks/cli-filter.mjs";
// @ts-expect-error zero-dep ESM hook module
import { decidePreToolUse, inspectOutputFilterWrapper } from "../src/hooks/agy-auto-approve.mjs";
import { agyHooksFilePath } from "../src/core/agy-binding.ts";
import { AgyFixpackState } from "../src/core/state.ts";
import {
  configureFeature,
  installSingleFeature,
  listFeaturesStatus,
  WRAP_BUILD_COMMANDS_WARNING_EN,
  WRAP_BUILD_COMMANDS_WARNING_ZH,
} from "../src/cli/installer.ts";
import { applyTuiKey, createTuiState, fieldsForTab, TUI_FIELDS } from "../src/cli/setup-tui.ts";

const HOOKS = join(import.meta.dir, "..", "src", "hooks");
const FILTER = join(HOOKS, "cli-filter.mjs");
const BUILD = { wrapBuildCommands: true };

const RUNS_REPO_CODE = [
  "npm test",
  "npm run build",
  "npm install",
  "bun test",
  "pnpm install",
  "yarn test",
  "npx eslint .",
  "npx tsc --noEmit",
  "cargo test",
  "cargo build",
  "pytest",
  "pytest tests/test_app.py",
  "python -m pytest tests/",
  "python -m ruff check .",
  "uv run pytest",
  "make test",
  "go test ./...",
  "go generate ./...",
  "eslint src",
  "prettier --check .",
  "biome check .",
  "vitest run",
  "jest",
  "mypy src",
  "pylint pkg",
  "ruff check .",
  "tsc --noEmit",
  "rustc main.rs",
  "cmake --build build",
  "gradle test",
  "./gradlew build",
  "mvn test",
  "dotnet test",
  "docker build .",
];

const DEFAULT_WRAPPED = [
  "rg foo src",
  "rg -n 'two words' src",
  "grep -rn TODO src",
  "fd -e ts . src",
  "tree -L 2",
  "git log -n 20",
  "git --no-pager log --oneline",
  "git blame src/a.ts",
  "git grep -n foo",
  "git shortlog -sn",
  "docker ps -a",
  "docker images",
  "docker inspect web",
  "kubectl get pods -A",
  "kubectl describe pod api",
];

describe("default output-filter scope", () => {
  it("leaves short-output commands alone (wrapping them only trips agy's cloud safety monitor)", () => {
    for (const cmd of ["git status", "git status -s", "git status --short", "git --no-pager status"]) {
      expect([cmd, shouldWrapCommand(cmd)]).toEqual([cmd, false]);
    }
  });

  it("does not wrap commands that run repository code", () => {
    for (const cmd of RUNS_REPO_CODE) expect([cmd, shouldWrapCommand(cmd)]).toEqual([cmd, false]);
    for (const cmd of RUNS_REPO_CODE) {
      const r = evaluatePreToolOutputFilter({ toolCall: { name: "run_command", args: { CommandLine: cmd } } }, { classify: false, defaultDecision: "allow", wrapBuildCommands: false });
      expect([cmd, r]).toEqual([cmd, { decision: "allow" }]);
    }
  });

  it("wraps read-only search and status commands", () => {
    for (const cmd of DEFAULT_WRAPPED) expect([cmd, shouldWrapCommand(cmd)]).toEqual([cmd, true]);
    const r = evaluatePreToolOutputFilter({ toolCall: { name: "run_command", args: { CommandLine: "git log -n 5" } } }, { classify: false, defaultDecision: "allow", filterScriptPath: FILTER, platform: "linux" });
    expect(r.overwrite?.CommandLine).toBe(`node '${FILTER}' --cap-bytes 7900 --cmd 'git log -n 5'`);
  });

  it("does not wrap default-set tools when a flag makes them start another program", () => {
    for (const cmd of [
      "rg --pre ./decode.sh foo",
      "rg --pre=./decode.sh foo",
      "rg --hostname-bin ./h foo",
      "fd -x cat",
      "fd . --exec ./run.sh",
      "fd -X wc -l",
      "git grep -Ovim foo",
      "git grep --open-files-in-pager=./x foo",
      "kubectl get pods --kubeconfig ./kc.yaml",
      "kubectl get pods --kubeconfig=./kc.yaml",
      "git -c core.fsmonitor=./x status",
      "git -C planted log",
      "git --git-dir=planted.git log",
      "git --git-dir planted.git status",
      "git --work-tree=. --git-dir=x status",
      "git --bare log",
      "tree-sitter test",
      "grep-foo bar",
    ]) {
      expect([cmd, shouldWrapCommand(cmd), shouldWrapCommand(cmd, BUILD)]).toEqual([cmd, false, false]);
    }
  });
});

describe("wrapBuildCommands opt-in", () => {
  it("wraps build/test/install commands only when the option is on", () => {
    for (const cmd of RUNS_REPO_CODE) expect([cmd, shouldWrapCommand(cmd, BUILD)]).toEqual([cmd, true]);
    const r = evaluatePreToolOutputFilter({ toolCall: { name: "run_command", args: { CommandLine: "cargo test" } } }, { classify: false, defaultDecision: "allow", filterScriptPath: FILTER, platform: "linux", wrapBuildCommands: true });
    expect(r.overwrite?.CommandLine).toBe(`node '${FILTER}' --cap-bytes 7900 --cmd 'cargo test'`);
  });

  it("the hook process reads the option from its --wrap-build-commands flag", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-scope-"));
    try {
      const payload = JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: "npm test" } }, cwd: dir, workspacePaths: [dir] });
      const hook = join(HOOKS, "agy-output-filter.mjs");
      const base = ["--phase", "pre", "--default-decision", "allow", "--state-dir", join(dir, "state")];
      const off = spawnSync("node", [hook, ...base], { input: payload, encoding: "utf8" });
      expect(JSON.parse(off.stdout)).toEqual({ decision: "allow" });
      const on = spawnSync("node", [hook, ...base, "--wrap-build-commands"], { input: payload, encoding: "utf8" });
      expect(JSON.parse(on.stdout).overwrite?.CommandLine).toContain("--cmd 'npm test'");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is off for configs written before the field existed", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-scope-"));
    try {
      const stateDir = join(dir, "agy-fixpack");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "config.json"), JSON.stringify({ contextCap: 300_000, stopGuard: { verifyCmd: "auto" } }), "utf8");
      expect(new AgyFixpackState(stateDir).getConfig().outputFilter).toEqual({ wrapBuildCommands: false });
      writeFileSync(join(stateDir, "config.json"), JSON.stringify({ outputFilter: { wrapBuildCommands: "yes" } }), "utf8");
      expect(new AgyFixpackState(stateDir).getConfig().outputFilter.wrapBuildCommands).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("feature config turns it on with the sandbox warning and installs the hook flag; list shows it", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-scope-"));
    try {
      const home = join(dir, "home");
      const projectDir = join(dir, "project");
      mkdirSync(home, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      const opts = { home, stateDir: join(dir, "state"), projectDir, shimDir: join(dir, "shim") };
      expect(installSingleFeature("output-filter", opts).ok).toBe(true);
      const hooksText = () => readFileSync(agyHooksFilePath(home), "utf8");
      expect(hooksText()).not.toContain("--wrap-build-commands");
      expect(listFeaturesStatus(opts).find((f) => f.id === "output-filter")?.config["wrapBuildCommands"]).toBe(false);

      const on = configureFeature("output-filter", { wrapBuildCommands: "true" }, opts);
      expect(on.ok).toBe(true);
      expect(on.warningsEn).toEqual([WRAP_BUILD_COMMANDS_WARNING_EN]);
      expect(on.warningsZh).toEqual([WRAP_BUILD_COMMANDS_WARNING_ZH]);
      expect(WRAP_BUILD_COMMANDS_WARNING_EN).toContain("outside agy's terminal sandbox");
      expect(WRAP_BUILD_COMMANDS_WARNING_EN).toContain("full user permissions");
      expect(WRAP_BUILD_COMMANDS_WARNING_EN).toContain("repositories you trust");
      expect(WRAP_BUILD_COMMANDS_WARNING_ZH).toContain("沙箱之外");
      expect(on.feature?.config["wrapBuildCommands"]).toBe(true);
      expect(on.feature?.summaryEn).toContain("wrapBuildCommands=on");
      expect(hooksText()).toContain("--wrap-build-commands");

      // Other config changes keep the option and do not repeat the warning
      const cap = configureFeature("output-filter", { capBytes: "6400" }, opts);
      expect(cap.ok).toBe(true);
      expect(cap.warningsEn).toBeUndefined();
      expect(hooksText()).toContain("--wrap-build-commands");

      const off = configureFeature("output-filter", { wrapBuildCommands: "false" }, opts);
      expect(off.ok).toBe(true);
      expect(off.warningsEn).toBeUndefined();
      expect(hooksText()).not.toContain("--wrap-build-commands");
      expect(configureFeature("output-filter", { wrapBuildCommands: "maybe" }, opts).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("the setup TUI lists the option under Output Filter with the warning, and warns when it is switched on", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-scope-"));
    try {
      const field = TUI_FIELDS.find((f) => f.id === "outputFilter.wrapBuildCommands")!;
      expect(field.kind).toBe("bool");
      expect(field.groupEn).toBe("Output Filter");
      expect(field.descEn).toContain("Off by default");
      expect(field.descEn).toContain("outside agy's terminal sandbox with your full user permissions");
      expect(field.descEn).toContain("npm scripts, postinstall, build.rs, conftest.py, Makefiles");
      expect(field.descEn).toContain("repositories you trust");
      expect(field.descZh).toContain("默认关闭");
      expect(field.descZh).toContain("沙箱之外");
      expect(field.descZh).toContain("信任的仓库");

      const state = createTuiState("en", { home: join(dir, "home"), projectDir: dir, stateDir: join(dir, "state") });
      expect(field.getValue(state)).toBe(false);
      const tier1 = fieldsForTab("tier1");
      state.cursorByTab.tier1 = tier1.findIndex((f) => f.id === field.id);
      applyTuiKey(state, "space");
      expect(state.config.outputFilter.wrapBuildCommands).toBe(true);
      expect(state.toast?.kind).toBe("warn");
      expect(state.toast?.text).toContain("outside agy's sandbox");
      applyTuiKey(state, "space");
      expect(state.config.outputFilter.wrapBuildCommands).toBe(false);
      expect(state.toast).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cli-filter.mjs accepts only --cmd", () => {
  it("refuses the removed --b64 and --cmd-env inputs without running anything", () => {
    expect(parseCliFilterArgs(["--cap-bytes", "7900", "--b64", "b:YnVuIHRlc3Q"]).ok).toBe(false);
    expect(parseCliFilterArgs(["--cap-bytes", "7900", "--cmd-env", "X"]).ok).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "agy-fp-scope-"));
    try {
      const marker = join(dir, "ran");
      const touch = `touch '${marker}'`;
      const b64 = `b:${Buffer.from(touch, "utf8").toString("base64url")}`;
      const viaB64 = spawnSync("node", [FILTER, "--cap-bytes", "7900", "--b64", b64], { encoding: "utf8" });
      expect(viaB64.status).toBe(2);
      const viaEnv = spawnSync("node", [FILTER, "--cap-bytes", "7900", "--cmd-env", "AGY_FIXPACK_FILTER_CMD"], {
        encoding: "utf8",
        env: { ...process.env, AGY_FIXPACK_FILTER_CMD: touch },
      });
      expect(viaEnv.status).toBe(2);
      expect(existsSync(marker)).toBe(false);
      const ok = spawnSync("node", [FILTER, "--cap-bytes", "7900", "--cmd", touch], { encoding: "utf8" });
      expect(ok.status).toBe(0);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the gate still asks for --b64 / --cmd-env wrapper spellings", async () => {
    const cwd = "/home/u/repo";
    const L = { platform: "linux", home: "/home/u", env: {}, rules: { allow: [], exclude: [] }, stateDir: "", judgeConfig: { enabled: false } };
    for (const cmd of [
      `node '${FILTER}' --cap-bytes 7900 --b64 b:YnVuIHRlc3Q`,
      `node '${FILTER}' --cap-bytes 7900 --cmd-env AGY_FIXPACK_FILTER_CMD`,
      `AGY_FIXPACK_FILTER_CMD='bun test' node '${FILTER}' --cap-bytes 7900 --cmd-env AGY_FIXPACK_FILTER_CMD`,
      `node '${FILTER}' --cmd-env AGY_FIXPACK_FILTER_CMD --cap-bytes 7900`,
    ]) {
      expect([cmd, inspectOutputFilterWrapper(cmd, "linux").kind]).toEqual([cmd, "invalid"]);
      const payload = { toolCall: { name: "run_command", args: { CommandLine: cmd } }, cwd, workspacePaths: [cwd], conversationId: "c1" };
      const d = await decidePreToolUse(payload, L);
      expect([cmd, d.decision]).toEqual([cmd, "ask"]);
      const bl = await decidePreToolUse(payload, { ...L, mode: "blacklist-only" });
      expect([cmd, bl.decision]).toEqual([cmd, "ask"]);
    }
  });
});
