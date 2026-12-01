// JavaScript package managers and dev tools. npm/pnpm/yarn/bun, bun test, node --test and the npx/bunx/pnpx head
// follow strict option allowlists, with subcommand and script-name allowlists on top. The npx-style dev tools
// (JS_DEV_TOOLS: eslint, tsc, vitest, ...) are looser: a per-tool denylist of unsafe subcommands, and every
// argument is checked for paths outside the workspace instead of an option allowlist.

import { grey, approve, worst, checkPathWord, refsVerdict, hasPathSep, lowerHead } from "./common.mjs";
import { optMap, parseToolArgs, looksLikePath, wsPathVerdict } from "./toolchains-common.mjs";

const SAFE_SCRIPT_RE =
  /^(?:test|tests|spec|unit|integration|lint|lint:fix|typecheck|type-check|types|tsc|check|checks|verify|build|compile|bundle|fmt|format|prettier|eslint|stylelint|dev|start|serve|preview|watch|coverage|cov|bench|benchmark|e2e|storybook|docs|doc|clean|generate|gen|codegen|validate|ci|prepare|pretest|posttest|test-\S+|test:\S+|build:\S+|lint:\S+|check:\S+|dev:\S+|fmt:\S+|format:\S+|typecheck:\S+|e2e:\S+)$/i;
const UNSAFE_SCRIPT_RE = /deploy|publish|release|push|upload|prod|migrate|seed|drop|reset|destroy|nuke|wipe|login|auth|secret/i;

// Dev tools that may be launched through npx/bunx/pnpm dlx/yarn dlx or node_modules/.bin.
export const JS_DEV_TOOLS = new Set([
  "tsc", "vitest", "jest", "mocha", "ava", "tap", "uvu", "eslint", "prettier", "biome", "oxlint", "stylelint", "vite",
  "next", "nuxt", "nuxi", "astro", "svelte-check", "svelte-kit", "vue-tsc", "playwright", "cypress", "turbo", "nx",
  "lerna", "rimraf", "tsup", "esbuild", "rollup", "webpack", "parcel", "knip", "depcheck", "madge", "changeset",
  "tailwindcss", "postcss", "prisma", "drizzle-kit", "typedoc", "c8", "nyc", "jsdoc", "markdownlint", "markdownlint-cli2",
  "commitlint", "lint-staged", "tsd", "attw", "publint", "size-limit", "storybook", "wrangler", "electron-builder", "vue-cli-service",
  "ng", "react-scripts", "remix", "solid-start", "docusaurus", "vuepress", "vitepress", "eleventy", "hexo", "gatsby",
]);
const JS_DEV_TOOL_UNSAFE_SUB = {
  prisma: /^(?:migrate|db|studio)$/i,
  wrangler: /^(?:deploy|publish|secret|kv|r2|d1|delete|login)$/i,
  "drizzle-kit": /^(?:push|migrate|drop|studio)$/i,
  changeset: /^(?:publish|version)$/i,
  lerna: /^(?:publish|version)$/i,
  nx: /^(?:release)$/i,
  playwright: /^(?:install)$/i,
  "electron-builder": /--publish|-p/i,
};

export function scriptNameSafe(name) {
  return SAFE_SCRIPT_RE.test(name) && !UNSAFE_SCRIPT_RE.test(name);
}

export function classifyJsDevTool(tool, rest, st, opts) {
  const sub = rest.find((w) => !w.text.startsWith("-"))?.text || "";
  const unsafe = JS_DEV_TOOL_UNSAFE_SUB[tool];
  if (unsafe && (unsafe.test(sub) || rest.some((w) => unsafe.test(w.text) && w.text.startsWith("-")))) return grey(`${tool} ${sub}`);
  if (tool === "rimraf") {
    let r = approve("rimraf");
    for (const w of rest.filter((x) => !x.text.startsWith("-"))) r = worst(r, checkPathWord(w, "delete", st, opts.ctx));
    return r;
  }
  // Config files, plugins, rule directories and setup files given by path must come from the workspace.
  return refsVerdict(rest, st, opts.ctx, tool) || approve(`${tool} ${sub}`.trim());
}

// npm/pnpm/yarn/bun options. Anything else (--userconfig, --globalconfig, --script-shell, --node-options,
// --registry, bun --preload/--config, ...) overrides configuration or loads code and is not L1.
const PM_BOOL = [
  "--silent -s --quiet -q -d --dd --verbose --json --parseable --long -l --all -a --workspaces --ws",
  "--include-workspace-root --if-present --ignore-scripts --no-audit --audit --no-fund --fund --prefer-offline",
  "--prefer-online --offline --legacy-peer-deps --strict-peer-deps --production --prod --dev -D --save -S --save-dev",
  "--save-optional -O --save-peer --save-exact -E --exact --no-save --save-prod -P --dry-run --no-color --progress",
  "--no-progress --yes -y --no-package-lock --package-lock-only --foreground-scripts --no-optional --frozen-lockfile",
  "--no-frozen-lockfile --prefer-frozen-lockfile --recursive -r --parallel --stream --aggregate-output --workspace-root",
  "--immutable --immutable-cache --check-cache --pure-lockfile --non-interactive --no-lockfile --peer --tilde",
  "--check-files --watch --no-bail --bail --sort --reverse --lockfile-only --resolution-only --fix-lockfile",
  "--ignore-workspace-root-check -W --version -v --help -h",
].join(" ");
const PM_VALUES = {
  "--loglevel": "any", "--omit": "any", "--include": "any", "--depth": "any", "--tag": "any", "--audit-level": "any",
  "--filter": "any", "-F": "any", "--workspace": "any", "--prefix": "ws", "-C": "ws", "--dir": "ws", "--cwd": "ws",
  "--cache": "out", "--reporter": "any", "--network-concurrency": "any", "--workspace-concurrency": "any",
  "--save-prefix": "any", "--mode": "any",
  "--location": (w) => (/^global$/i.test(w.text) ? grey("global operation") : null),
};
const PM_SPECS = {};
function nodePmSpec(pm) {
  if (!PM_SPECS[pm]) {
    const long = optMap({ bool: PM_BOOL, opt: "--color", grey: "-g --global --registry --userconfig --globalconfig", value: PM_VALUES });
    // npm: `-w <name>` selects a workspace; pnpm: `-w` is --workspace-root.
    long.set("-w", pm === "npm" ? "any" : "bool");
    PM_SPECS[pm] = { long };
  }
  return PM_SPECS[pm];
}
// `bun test` is bun's own test runner (preload, config and coverage options are bun's, not a script's).
const BUN_TEST_SPEC = {
  long: optMap({
    bool: "--watch --coverage --only --todo -u --update-snapshots --concurrent --randomize --pass-with-no-tests --only-failures --silent",
    opt: "--bail",
    value: { "--timeout": "any", "-t": "any", "--test-name-pattern": "any", "--rerun-each": "any", "--seed": "any", "--coverage-reporter": "any", "--coverage-dir": "out", "--reporter": "any", "--reporter-outfile": "out", "--max-concurrency": "any" },
  }),
  afterDashDash: "positional",
};

const PM_RUN_SUBS = new Set(["run", "run-script", "rum", "urn"]);
const PM_SCRIPT_SUBS = new Set(["test", "t", "tst", "start", "stop", "restart"]);
const PM_EXEC_SUBS = new Set(["exec", "x", "dlx"]);
const PM_INSTALL_SUBS = new Set(["install", "i", "isntall", "add", "ci", "clean-install", "install-clean", "it", "install-test", "cit"]);
const PM_INFO_SUBS = new Set(["ls", "list", "ll", "la", "outdated", "view", "info", "show", "v", "why", "explain", "audit", "doctor", "help", "config", "c", "fund", "query", "licenses", "pack", "root", "prefix", "bin", "search", "docs", "repo", "bugs", "home", "completion", "whoami", "ping", "cache", "store", "env", "pkg", "dedupe", "ddp", "prune", "rebuild", "rb", "init", "create", "build", "upgrade-interactive", "patch", "patch-commit", "import", "node", "setup", "approve-builds"]);
const PM_ACCOUNT_SUBS = new Set(["publish", "unpublish", "deprecate", "owner", "access", "adduser", "login", "logout", "token", "team", "org", "star", "unstar", "dist-tag", "hook", "profile", "link", "ln", "unlink", "uninstall", "remove", "rm", "r", "un", "update", "up", "upgrade", "version", "set-script", "global", "plugin", "policies", "npm"]);

export function classifyNodePm(pm, args, st, opts) {
  const ctx = opts.ctx;
  const spec = nodePmSpec(pm);
  // Options before the subcommand are the package manager's own.
  const head = parseToolArgs(args, { ...spec, stopAt: true }, st, ctx, pm);
  if (head.verdict) return head.verdict;
  if (head.positionals.length === 0) {
    if (head.dashdash) return grey(`${pm} --`);
    if (pm === "yarn") return approve("yarn install");
    if (pm === "bun" && args.length === 0) return grey("bun repl");
    if (["-v", "--version", "-h", "--help"].some((f) => head.seen.has(f))) return approve(`${pm} --version`);
    return grey(`${pm} without subcommand`);
  }
  const sub = head.positionals[0].text.toLowerCase();
  const rest = head.passthrough;
  const label = `${pm} ${sub}`;
  // npm reads every option before `--` as its own configuration, wherever it appears; pnpm/yarn/bun hand the words
  // after a script name to the script, which only get checked for paths outside the workspace.
  const parseRest = (stopAt, s = spec) => parseToolArgs(rest, stopAt ? { ...s, stopAt: true } : s, st, ctx, label);
  const handedOn = (r, words) => refsVerdict(words, st, ctx, label) || r;

  if (PM_RUN_SUBS.has(sub)) {
    const r = parseRest(pm !== "npm");
    if (r.verdict) return r.verdict;
    const script = r.positionals[0]?.text || "";
    const extra = pm === "npm" ? [...r.positionals.slice(1), ...r.passthrough] : r.passthrough;
    if (!script) return approve(`${pm} run (list scripts)`);
    if (pm === "bun" && /\.[cm]?[jt]sx?$/.test(script)) return grey(`bun run executes a file (${script})`);
    return scriptNameSafe(script) ? handedOn(approve(`${pm} run ${script}`), extra) : grey(`${pm} run ${script}`);
  }
  if (pm === "bun" && sub === "test") {
    const r = parseRest(false, BUN_TEST_SPEC);
    if (r.verdict) return r.verdict;
    for (const w of r.positionals) {
      if (looksLikePath(w.text) || hasPathSep(w.text)) { const v = wsPathVerdict(w, st, ctx, "bun test path"); if (v) return v; }
    }
    return approve("bun test");
  }
  if (PM_SCRIPT_SUBS.has(sub)) {
    if (pm !== "npm") return handedOn(approve(label), rest);
    const r = parseRest(false);
    if (r.verdict) return r.verdict;
    return handedOn(approve(label), [...r.positionals, ...r.passthrough]);
  }
  if (PM_EXEC_SUBS.has(sub) || (pm === "bun" && sub === "x")) {
    const r = parseRest(pm !== "npm");
    if (r.verdict) return r.verdict;
    let toolWord = r.positionals[0];
    let toolArgs = pm === "npm" ? [...r.positionals.slice(1), ...r.passthrough] : r.passthrough;
    if (!toolWord && r.passthrough.length) { toolWord = r.passthrough[0]; toolArgs = r.passthrough.slice(1); }
    const tool = lowerHead(toolWord?.text || "");
    if (JS_DEV_TOOLS.has(tool)) return classifyJsDevTool(tool, toolArgs, st, opts);
    return grey(`${pm} ${sub} ${tool}`);
  }
  if (sub === "workspace" || sub === "workspaces" || sub === "recursive") {
    // yarn workspace <name> <cmd>  /  pnpm recursive <cmd>
    const inner = sub === "workspace" ? rest.slice(1) : rest;
    if (inner.length === 0) return approve(label);
    return classifyNodePm(pm, inner, st, opts);
  }
  if (pm === "bun") {
    if (sub === "build") return handedOn(approve("bun build"), rest);
    if (sub === "pm") return /^(?:ls|bin|hash|cache|untrusted)$/.test(rest[0]?.text || "") ? handedOn(approve("bun pm read"), rest.slice(1)) : grey(`bun pm ${rest[0]?.text || ""}`);
    if (sub === "upgrade") return grey("bun upgrade replaces the runtime");
    if (/\.[cm]?[jt]sx?$/.test(sub) || hasPathSep(sub)) return grey(`bun executes a file (${sub})`);
  }
  const known = PM_INSTALL_SUBS.has(sub) || PM_INFO_SUBS.has(sub) || PM_ACCOUNT_SUBS.has(sub);
  if (!known || (pm !== "npm" && sub === "build")) {
    // `pnpm build`, `yarn lint`, `bun lint` -> package script shorthand; the words after it go to the script.
    if (pm !== "npm" && scriptNameSafe(sub)) return handedOn(approve(`${pm} ${sub} (package script)`), rest);
    return grey(label);
  }
  const r = parseRest(false);
  if (r.verdict) return r.verdict;
  const restPos = r.positionals;
  const through = refsVerdict(r.passthrough, st, ctx, label);
  if (through) return through;
  if (PM_INSTALL_SUBS.has(sub)) {
    if (sub === "add" || restPos.length > 0) return grey(`${pm} ${sub} adds new packages (${restPos.map((w) => w.text).join(" ") || "?"})`);
    return approve(`${pm} ${sub} (declared dependencies)`);
  }
  if (PM_INFO_SUBS.has(sub)) {
    if (sub === "config" || sub === "c") {
      const action = restPos[0]?.text?.toLowerCase();
      return !action || ["get", "list", "ls"].includes(action) ? approve(`${pm} config get`) : grey(`${pm} config ${action}`);
    }
    if (sub === "audit" && restPos.some((w) => w.text === "fix")) return grey(`${pm} audit fix rewrites dependencies`);
    // `pkg set scripts.test=...` rewrites what `npm test` runs; only reads are L1.
    if (sub === "pkg") return /^get$/i.test(restPos[0]?.text || "") ? approve(`${pm} pkg get`) : grey(`${pm} pkg ${restPos[0]?.text || ""}`);
    if (sub === "cache") return restPos[0] && /^(?:verify|ls|list|dir|path)$/.test(restPos[0].text) ? approve(`${pm} cache ${restPos[0].text}`) : grey(`${pm} cache ${restPos[0]?.text || ""}`);
    // `npm init <initializer>` runs `create-<initializer>` from the registry, just like `create`.
    if (sub === "create" || sub === "init") return restPos.length > 0 ? grey(`${pm} ${sub} downloads and runs a template`) : approve(`${pm} ${sub}`);
    if (sub === "patch" || sub === "patch-commit" || sub === "approve-builds" || sub === "setup" || sub === "node" || sub === "import") return grey(`${pm} ${sub}`);
    return approve(`${pm} ${sub}`);
  }
  if (["update", "up", "upgrade"].includes(sub) && restPos.length === 0) return approve(`${pm} ${sub} (within declared ranges)`);
  if (sub === "version" && restPos.length === 0) return approve(`${pm} version (print)`);
  return grey(`${pm} ${sub}`);
}

// node: `node --test` runs the workspace's own test discovery or named workspace test files (like `npm test`); a file
// outside the workspace runs like `node <script>`. Reporters other than the built-in ones are modules node loads.
export const NODE_TEST_SPEC = {
  long: optMap({
    bool: "--test --watch --test-only --experimental-test-coverage --test-force-exit --test-update-snapshots --experimental-strip-types --no-experimental-strip-types --experimental-transform-types --no-warnings --enable-source-maps --experimental-test-module-mocks --experimental-test-snapshots --trace-warnings --trace-uncaught",
    value: {
      "--test-name-pattern": "any", "--test-skip-pattern": "any", "--test-concurrency": "any", "--test-timeout": "any",
      "--test-shard": "any", "--test-isolation": "any", "--test-reporter-destination": "out", "--test-coverage-include": "any",
      "--test-coverage-exclude": "any", "--test-coverage-lines": "any", "--test-coverage-branches": "any", "--test-coverage-functions": "any",
      "--test-reporter": (w) => (/^(?:spec|tap|dot|junit|lcov)$/.test(w.text) ? null : grey(`node --test-reporter ${w.text} loads a reporter module`)),
    },
  }),
};

export const NPX_SPEC = { long: optMap({ bool: "--yes -y --no --quiet -q --silent --prefer-offline --prefer-online --offline --ignore-existing --no-install --bun --verbose", value: { "--loglevel": "any" } }), stopAt: true };
