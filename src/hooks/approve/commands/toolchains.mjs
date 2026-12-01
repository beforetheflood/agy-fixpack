// Toolchain router (classifyToolchain) and the Python tools. pip, pytest and uv follow strict option allowlists;
// the python interpreter is L1 only for --version and allowlisted -m modules. The router dispatches to the JS,
// native and JVM/.NET handlers; the remaining tools it handles inline (deno, poetry/pdm/hatch, gofmt-style
// linters, rustup, meson/buck2/vcpkg, dotnet info subcommands, ...) are looser: subcommand allowlists with
// arguments checked for outside paths, not option allowlists.

import { grey, isVersionOrHelp, approve, writePaths, refsVerdict, hasPathSep, checkPathWord, lowerHead, worst, readPaths } from "./common.mjs";
import { optMap, parseToolArgs, wsPathVerdict, looksLikePath } from "./toolchains-common.mjs";
import { classifyNodePm, NPX_SPEC, JS_DEV_TOOLS, classifyJsDevTool, NODE_TEST_SPEC, scriptNameSafe } from "./toolchains-js.mjs";
import { classifyDotnetBuild, MSBUILD_PREFIX, MVN_SPEC, GRADLE_SPEC, dotnetSpec } from "./toolchains-jvm-dotnet.mjs";
import { classifyGo, classifyCargo, classifyMake, classifyCmake, CTEST_SPEC, NINJA_SPEC, classifyBazel } from "./toolchains-native.mjs";

const PY_MODULE_TOOLS = new Set([
  "pytest", "unittest", "mypy", "ruff", "black", "isort", "flake8", "pylint", "pyright", "coverage", "tox", "nox", "doctest",
  "compileall", "py_compile", "pydoc", "build", "pip", "venv", "pyflakes", "bandit", "pycodestyle", "pydocstyle", "json.tool",
  "site", "sphinx", "mkdocs", "hatch", "pdm", "poetry", "uv", "pre_commit", "pre-commit", "ty", "basedpyright",
]);
const PY_TOOLS = new Set([
  "pytest", "py.test", "mypy", "ruff", "black", "isort", "flake8", "pylint", "pyright", "basedpyright", "coverage", "tox",
  "nox", "bandit", "pycodestyle", "pydocstyle", "pyflakes", "sphinx-build", "mkdocs", "ty", "yapf", "autopep8", "vulture",
]);

function classifyPython(n, args, st, opts) {
  const t = args.map((w) => w.text);
  if (t.length === 0) return grey("interactive Python");
  if (isVersionOrHelp(args, n) || t[0] === "-V" || t[0] === "-VV") return approve("python --version");
  let i = 0;
  while (i < t.length && (/^-[BbdEhiIOPqRsSuvWx]+$/.test(t[i]) || /^-\d+(?:\.\d+)?(?:-\d+)?$/.test(t[i]))) i += 1;
  if (t[i] === "-W" || t[i] === "-X") i += 2;
  if (t[i] === "-c") return grey("python -c inline code");
  if (t[i] === "-m") {
    const mod = (t[i + 1] || "").toLowerCase();
    const rest = args.slice(i + 2);
    if (mod === "pip" || mod === "pip3") return classifyPip(rest, st, opts);
    if (mod === "venv" || mod === "virtualenv") {
      const target = rest.find((w) => !w.text.startsWith("-"));
      return target ? writePaths([target], st, opts.ctx) : approve("python -m venv");
    }
    if (mod === "http.server" || mod === "smtpd" || mod === "pdb" || mod === "code" || mod === "idlelib") return grey(`python -m ${mod}`);
    if (mod === "uv" || mod === "poetry" || mod === "pdm" || mod === "hatch") return classifyToolchain(mod, rest, st, opts) || grey(`python -m ${mod}`);
    if (mod === "pytest" || mod === "py.test") return classifyPytest(rest, st, opts, `python -m ${mod}`);
    if (PY_TOOLS.has(mod)) return classifyPyTool(mod, rest, st, opts);
    if (PY_MODULE_TOOLS.has(mod)) return refsVerdict(rest, st, opts.ctx, `python -m ${mod}`) || approve(`python -m ${mod}`);
    return grey(`python -m ${mod}`);
  }
  const script = t[i] || "";
  if (/\.pyc?$/i.test(script) || hasPathSep(script)) return grey(`runs a Python script (${script})`);
  return grey(`python ${script}`);
}

// pytest: -c/--rootdir/--confcutdir decide which conftest.py and ini files load, -p loads a plugin module and
// -o/--override-ini can add any of those through addopts; test paths must be the workspace's own.
const PYTEST_SPEC = {
  short: new Map([
    ...[..."qvxslh"].map((c) => [c, "bool"]),
    ["k", "any"], ["m", "any"], ["r", "any"], ["n", "any"], ["W", "any"], ["c", "ws"],
    ["p", (w) => (/^no:[\w.-]+$/.test(w.text) ? null : grey(`pytest -p ${w.text} loads a plugin`))],
  ]),
  long: optMap({
    bool: [
      "--lf --last-failed --ff --failed-first --nf --new-first --sw --stepwise --sw-skip --stepwise-skip --co",
      "--collect-only --disable-warnings --disable-pytest-warnings --strict-markers --strict-config --strict --runxfail",
      "--showlocals --setup-show --setup-only --setup-plan --no-header --no-summary --doctest-modules --cov-branch",
      "--no-cov --no-cov-on-fail --exitfirst --quiet --verbose --pyargs --fixtures --fixtures-per-test --markers",
      "--cache-show --cache-clear --full-trace --version --help --forked --benchmark-skip --benchmark-only",
      "--benchmark-disable --hypothesis-show-statistics --instafail --picked --last-failed-no-failures",
    ].join(" "),
    opt: "--cov",
    value: {
      "--lfnf": "any", "--deselect": "any", "--ignore": "ws", "--ignore-glob": "any", "--durations": "any",
      "--durations-min": "any", "--maxfail": "any", "--tb": "any", "--capture": "any", "--color": "any",
      "--code-highlight": "any", "--cov-report": "refs", "--cov-config": "ws", "--cov-fail-under": "any",
      "--cov-context": "any", "--junitxml": "out", "--junit-xml": "out", "--html": "out", "--basetemp": "out",
      "--timeout": "any", "--reruns": "any", "--reruns-delay": "any", "--log-cli-level": "any", "--log-level": "any",
      "--log-file": "out", "--log-format": "any", "--import-mode": "any", "--asyncio-mode": "any", "--dist": "any",
      "--numprocesses": "any", "--maxprocesses": "any", "--rootdir": "ws", "--confcutdir": "ws", "--config-file": "ws",
      "--inifile": "ws", "--doctest-glob": "any", "--randomly-seed": "any", "--keyword": "any", "--pythonwarnings": "any",
      "--count": "any", "--picked-mode": "any",
    },
  }),
  afterDashDash: "positional",
};

function classifyPytest(args, st, opts, label = "pytest") {
  const ctx = opts.ctx;
  const r = parseToolArgs(args, PYTEST_SPEC, st, ctx, label);
  if (r.verdict) return r.verdict;
  for (const w of r.positionals) {
    // Node ids: tests/test_x.py::TestA::test_b[param]
    const path = w.text.replace(/::[\s\S]*$/, "");
    const v = wsPathVerdict({ ...w, text: path, raw: path }, st, ctx, `${label} test path`);
    if (v) return v;
  }
  return approve(label);
}

/** Linters/type checkers/runners from PY_TOOLS other than pytest. */
function classifyPyTool(n, args, st, opts) {
  if (n === "pytest" || n === "py.test") return classifyPytest(args, st, opts, n);
  // pylint --init-hook runs Python code before linting.
  if (n === "pylint" && args.some((w) => /^--init-hook(?:=|$)/.test(w.text))) return grey("pylint --init-hook runs code");
  return refsVerdict(args, st, opts.ctx, n) || approve(n);
}

// pip options that neither change where packages come from nor where they are installed.
const PIP_GLOBAL = {
  bool: "-q --quiet -v --verbose --isolated --no-cache-dir --disable-pip-version-check --no-input --no-color --require-virtualenv --version -V",
  value: { "--log": "out", "--timeout": "any", "--retries": "any", "--exists-action": "any", "--python": "ws" },
};
const PIP_GLOBAL_SPEC = { long: optMap(PIP_GLOBAL), stopAt: true };
const PIP_INSTALL_BOOL = `${PIP_GLOBAL.bool} --upgrade --no-deps --pre --require-hashes --no-build-isolation --dry-run --force-reinstall --ignore-installed --no-warn-script-location --no-warn-conflicts --prefer-binary --no-compile --compile --use-pep517 --no-use-pep517 --check-build-dependencies --no-clean --no-index`;
const PIP_INSTALL_VALUES = { ...PIP_GLOBAL.value, "--upgrade-strategy": "any", "--progress-bar": "any", "--only-binary": "any", "--no-binary": "any", "--report": "out", "--config-settings": "refs" };

/** A requirements/constraints file: a URL pulls an unreviewed package list; a path must be readable. */
function pipRequirementFile(w, st, ctx) {
  const value = w.text;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) return grey(`pip install from a remote requirements file (${value})`);
  const pr = checkPathWord(w, "read", st, ctx);
  return pr.verdict === "approve" ? null : pr;
}

function classifyPip(args, st, opts) {
  const ctx = opts.ctx;
  const head = parseToolArgs(args, PIP_GLOBAL_SPEC, st, ctx, "pip");
  if (head.verdict) return head.verdict;
  const sub = (head.positionals[0]?.text || "").toLowerCase();
  const rest = head.passthrough;
  if (!sub) return head.seen.has("--version") || head.seen.has("-V") ? approve("pip --version") : grey("pip without subcommand");
  if (["list", "show", "freeze", "check", "help", "inspect", "config", "debug", "search", "index", "cache", "hash", "download"].includes(sub)) {
    if (sub === "config" && /^(?:set|unset|edit)$/.test(rest[0]?.text || "")) return grey("pip config write");
    if (sub === "cache" && /^(?:purge|remove)$/.test(rest[0]?.text || "")) return grey("pip cache purge");
    if (sub === "download" && rest.some((w) => /^(?:-i|--index-url|--extra-index-url|-f|--find-links|--trusted-host)/.test(w.text))) return grey("pip download from another package source");
    return refsVerdict(rest, st, ctx, `pip ${sub}`) || approve(`pip ${sub}`);
  }
  if (sub !== "install") return grey(`pip ${sub}`);
  const pkgs = [];
  const editable = (w) => { if (w.text !== "." && !/^\.[\\/]/.test(w.text)) pkgs.push(w.text); return null; };
  const spec = {
    short: new Map([["q", "bool"], ["v", "bool"], ["U", "bool"], ["I", "bool"], ["C", "refs"], ["r", pipRequirementFile], ["c", pipRequirementFile], ["e", editable]]),
    long: optMap({ bool: PIP_INSTALL_BOOL, value: { ...PIP_INSTALL_VALUES, "--requirement": pipRequirementFile, "--constraint": pipRequirementFile, "--editable": editable } }),
  };
  const r = parseToolArgs(rest, spec, st, ctx, "pip install");
  if (r.verdict) return r.verdict;
  for (const w of r.positionals) {
    if (w.text === "." || /^\.[\\/]/.test(w.text)) { const v = wsPathVerdict(w, st, ctx, "pip install path"); if (v) return v; continue; }
    pkgs.push(w.text);
  }
  return pkgs.length === 0 ? approve("pip install (declared requirements)") : grey(`pip install new packages (${pkgs.join(" ")})`);
}

// uv: --with/--index*/--find-links/--config-file/--python <path> change what gets installed or which interpreter runs.
const UV_SPEC = {
  long: optMap({
    bool: "-q --quiet -v --verbose --frozen --locked --offline --no-sync --all-extras --dev --no-dev --only-dev --all-groups --all-packages --native-tls --no-cache -n --no-progress --reinstall --upgrade -U --refresh --isolated --no-editable --inexact --exact --no-install-project --no-install-workspace --dry-run --check --invert --outdated --no-hashes --seed --no-config --help -h --version -V --no-dedupe --universal --no-header --no-annotate",
    value: {
      "--extra": "any", "--group": "any", "--no-group": "any", "--only-group": "any", "--package": "any", "--color": "any",
      "--directory": "ws", "--project": "ws", "--upgrade-package": "any", "-P": "any", "--depth": "any", "-d": "any",
      "--format": "any", "-o": "out", "--output-file": "out", "--prompt": "any", "--prune": "any", "--cache-dir": "out",
      "--python": (w, st, ctx, label) => (looksLikePath(w.text) || hasPathSep(w.text) ? wsPathVerdict(w, st, ctx, label) : null),
      "-p": (w, st, ctx, label) => (looksLikePath(w.text) || hasPathSep(w.text) ? wsPathVerdict(w, st, ctx, label) : null),
    },
  }),
};

export function classifyToolchain(n, args, st, opts) {
  const ctx = opts.ctx;
  const t = args.map((w) => w.text);
  const pos = t.filter((x) => !x.startsWith("-"));
  const sub = (pos[0] || "").toLowerCase();
  if (["npm", "pnpm", "yarn", "bun", "yarnpkg"].includes(n)) return classifyNodePm(n === "yarnpkg" ? "yarn" : n, args, st, opts);
  if (n === "npx" || n === "bunx" || n === "pnpx") {
    // npx: options come before the command; everything after it belongs to the command.
    const r = parseToolArgs(args, NPX_SPEC, st, ctx, n);
    if (r.verdict && /(?:^|\s)(?:-p|--package)\b/.test(r.verdict.reason)) return grey(`${n} --package installs arbitrary packages`);
    if (r.verdict) return r.verdict;
    const tool = lowerHead(r.positionals[0]?.text || "").replace(/@[^/]*$/, "");
    if (JS_DEV_TOOLS.has(tool)) return classifyJsDevTool(tool, r.passthrough, st, opts);
    return grey(`${n} ${tool}`);
  }
  if (JS_DEV_TOOLS.has(n)) return classifyJsDevTool(n, args, st, opts);
  if (n === "node" || n === "nodejs") {
    if (t.length === 0) return grey("node REPL");
    if (t.some((x) => /^-(?:e|p|-eval|-print|r|-require|-import|-loader|-experimental-loader)$/.test(x) || /^--(?:require|import|loader|experimental-loader)=/.test(x))) return grey("node inline code / preload");
    if (t.includes("--test")) {
      const r = parseToolArgs(args, NODE_TEST_SPEC, st, ctx, "node");
      if (r.verdict) return r.verdict;
      for (const w of [...r.positionals, ...r.passthrough]) {
        const v = wsPathVerdict(w, st, ctx, "node --test file");
        if (v) return grey(`node --test runs a file outside the workspace like a script (${w.text})`);
      }
      return approve("node --test");
    }
    if (t[0] === "--check" || t[0] === "-c") {
      const files = args.slice(1);
      if (files.length === 0 || files.some((w) => w.text.startsWith("-"))) return grey("node --check with options");
      return worst(approve("node --check"), readPaths(files, st, ctx, "read"));
    }
    return grey(`node runs a script (${t.find((x) => !x.startsWith("-")) || "?"})`);
  }
  if (n === "deno") {
    // Remote and registry specifiers (https:, npm:, jsr:) fetch and run code; config/import maps must be local.
    if (t.some((x) => /(?:^|=)(?:https?|npm|jsr|data|blob):/i.test(x))) return grey(`deno ${sub} with a remote module or registry specifier`);
    if (["test", "lint", "fmt", "check", "info", "doc", "bench", "types", "coverage", "compile"].includes(sub)) return refsVerdict(args, st, ctx, `deno ${sub}`) || approve(`deno ${sub}`);
    if (sub === "task") return scriptNameSafe(pos[1] || "") ? refsVerdict(args, st, ctx, "deno task") || approve(`deno task ${pos[1]}`) : grey(`deno task ${pos[1] || ""}`);
    return grey(`deno ${sub}`);
  }
  if (["python", "python3", "py", "python2"].includes(n) || /^python3\.\d+$/.test(n)) return classifyPython(n, args, st, opts);
  if (n === "pip" || n === "pip3") return classifyPip(args, st, opts);
  if (PY_TOOLS.has(n)) return classifyPyTool(n, args, st, opts);
  if (n === "pre-commit") return ["run", "install", "validate-config", "validate-manifest", "--version"].includes(sub) ? (sub === "install" ? grey("pre-commit install writes .git/hooks") : refsVerdict(args, st, ctx, "pre-commit") || approve(`pre-commit ${sub}`)) : grey(`pre-commit ${sub}`);
  if (n === "uv") {
    const head = parseToolArgs(args, { ...UV_SPEC, stopAt: true }, st, ctx, "uv");
    if (head.verdict) return head.verdict;
    const usub = (head.positionals[0]?.text || "").toLowerCase();
    const rest = head.passthrough;
    if (usub === "run") {
      const r = parseToolArgs(rest, { ...UV_SPEC, stopAt: true }, st, ctx, "uv run");
      if (r.verdict) return r.verdict;
      const innerWord = r.positionals[0] || r.passthrough[0];
      if (!innerWord) return grey("uv run");
      const innerArgs = r.positionals[0] ? r.passthrough : r.passthrough.slice(1);
      const innerName = lowerHead(innerWord.text);
      if (PY_TOOLS.has(innerName) || ["python", "python3"].includes(innerName)) return classifyToolchain(innerName, innerArgs, st, opts) || grey(`uv run ${innerName}`);
      return grey(`uv run ${innerName}`);
    }
    if (usub === "pip") return classifyPip(rest, st, opts);
    const r = parseToolArgs(rest, UV_SPEC, st, ctx, `uv ${usub}`);
    if (r.verdict) return r.verdict;
    const upos = r.positionals.map((w) => w.text);
    if (["sync", "lock", "tree", "venv", "version", "help", "export", "build", "cache"].includes(usub)) {
      if (usub === "venv" && r.positionals[0]) { const w = checkPathWord(r.positionals[0], "write", st, ctx); if (w.verdict !== "approve") return w; }
      return refsVerdict(r.positionals, st, ctx, `uv ${usub}`) || approve(`uv ${usub}`);
    }
    if (usub === "python") return /^(?:list|find|dir)$/.test(upos[0] || "") ? approve("uv python read") : grey(`uv python ${upos[0] || ""}`);
    return grey(`uv ${usub}`);
  }
  if (n === "poetry" || n === "pdm" || n === "hatch" || n === "pipenv" || n === "rye") {
    if (sub === "run") {
      const runIdx = t.indexOf("run");
      const innerName = lowerHead(pos[1] || "");
      const innerArgs = args.slice(t.indexOf(pos[1], runIdx + 1) + 1);
      const pre = refsVerdict(args.slice(0, runIdx + 1), st, ctx, `${n} run`);
      if (pre) return pre;
      if (PY_TOOLS.has(innerName)) return classifyPyTool(innerName, innerArgs, st, opts);
      if (n === "pdm" || n === "hatch") return scriptNameSafe(innerName) ? refsVerdict(innerArgs, st, ctx, `${n} run`) || approve(`${n} run ${innerName}`) : grey(`${n} run ${innerName}`);
      return grey(`${n} run ${innerName}`);
    }
    const refs = refsVerdict(args, st, ctx, n);
    if (refs) return refs;
    if (["install", "sync", "lock", "check", "show", "build", "env", "list", "info", "graph", "export"].includes(sub)) {
      if (sub === "env" && !/^(?:info|list)$/.test(pos[1] || "")) return grey(`${n} env ${pos[1] || ""}`);
      return approve(`${n} ${sub}`);
    }
    if (n === "hatch" && sub === "test") return approve("hatch test");
    return grey(`${n} ${sub}`);
  }
  if (n === "go") return classifyGo(args, st, opts);
  if (["gofmt", "goimports", "golangci-lint", "staticcheck", "govulncheck", "gopls", "revive", "errcheck", "gotestsum"].includes(n)) return refsVerdict(args, st, ctx, n) || approve(n);
  if (n === "cargo") return classifyCargo(args, st, opts);
  if (["rustc", "rustfmt", "rustup", "clippy-driver", "rust-analyzer"].includes(n)) {
    if (n === "rustup") return /^(?:show|which|--version|component|target|toolchain|doc|help)$/.test(sub) && !/^(?:add|install|remove|uninstall)$/.test(pos[1] || "") ? approve(`rustup ${sub}`) : grey(`rustup ${sub}`);
    return n === "rustc" ? grey("rustc compiles arbitrary code") : refsVerdict(args, st, ctx, n) || approve(n);
  }
  if (n === "make" || n === "gmake" || n === "mingw32-make" || n === "nmake") return classifyMake(n, args, st, opts);
  if (n === "cmake") return classifyCmake(args, st, opts);
  if (n === "ctest") {
    const r = parseToolArgs(args, CTEST_SPEC, st, ctx, "ctest");
    if (r.verdict) return r.verdict;
    return r.positionals.length || r.passthrough.length ? grey("ctest with extra arguments") : approve("ctest");
  }
  if (n === "ninja") {
    const r = parseToolArgs(args, NINJA_SPEC, st, ctx, "ninja");
    return r.verdict || refsVerdict([...r.positionals, ...r.passthrough], st, ctx, "ninja") || approve("ninja");
  }
  if (n === "bazel" || n === "bazelisk") return classifyBazel(n, args, st, opts);
  if (n === "msbuild" || n === "msbuild.exe") return classifyDotnetBuild(n, args, { long: optMap({}), prefix: MSBUILD_PREFIX }, st, ctx);
  if (["meson", "buck2", "pants", "scons", "xmake", "premake5", "devenv", "vcpkg", "conan"].includes(n)) {
    // Native/cross files, config files and site dirs given by path must be the workspace's.
    const refs = refsVerdict(args, st, ctx, n);
    if (refs) return refs;
    if (n === "meson") {
      if (t.some((x) => /^--wrap(?:per)?(?:=|$)/.test(x))) return grey("meson test --wrapper runs tests under another program");
      return /^(?:compile|test|setup|configure|introspect|dist|init|format|fmt)$/.test(sub) ? approve(`meson ${sub}`) : grey(`meson ${sub}`);
    }
    if (n === "buck2" || n === "pants") return /^(?:build|test|query|cquery|aquery|info|version|help|coverage|fetch|sync|lint|check|fmt|tidy|list|peek|dependencies|dependents|targets)$/.test(sub) ? approve(`${n} ${sub}`) : grey(`${n} ${sub}`);
    if (n === "vcpkg" || n === "conan") return /^(?:list|search|info|graph|inspect|profile|help|version|--version)$/.test(sub) || (sub === "install" && pos.length === 1) ? approve(`${n} ${sub}`) : grey(`${n} ${sub}`);
    if (n === "devenv" && t.some((x) => /^[/-](?:command|run|runexit|edit|debugexe)$/i.test(x))) return grey("devenv runs a command or program");
    return approve(n);
  }
  if (n === "mvn" || n === "mvnd") {
    if (t.some((x) => /^(?:-s|--settings|-gs|--global-settings|-t|--toolchains)(?:=|$)/.test(x))) return grey("mvn with an alternate settings or toolchains file");
    const r = parseToolArgs(args, MVN_SPEC, st, ctx, "mvn");
    if (r.verdict) return r.verdict;
    const phases = r.positionals.map((w) => w.text.toLowerCase());
    if (phases.some((x) => /deploy|release|site-deploy|gpg|scm:|versions:set|exec:/.test(x))) return grey(`mvn ${phases.join(" ")}`);
    return approve(`mvn ${phases.join(" ")}`.trim());
  }
  if (n === "gradle" || n === "gradlew") {
    if (t.some((x) => /^(?:-I|--init-script|-g|--gradle-user-home)(?:=|$)|^-I./.test(x))) return grey("gradle init script or alternate Gradle user home");
    if (t.some((x) => x === "--scan")) return grey("gradle --scan uploads a build scan");
    const r = parseToolArgs(args, GRADLE_SPEC, st, ctx, "gradle");
    if (r.verdict) return r.verdict;
    const tasks = r.positionals.map((w) => w.text);
    if (tasks.some((x) => /publish|deploy|release|upload|bintray|signing|wrapper/i.test(x))) return grey(`gradle ${tasks.join(" ")}`);
    return approve(`gradle ${tasks.join(" ")}`.trim());
  }
  if (n === "dotnet") {
    if (["build", "test", "restore", "format", "clean", "pack", "msbuild"].includes(sub)) {
      if (t[0] !== pos[0]) return grey(`dotnet ${t[0]} before the subcommand`);
      return classifyDotnetBuild(`dotnet ${sub}`, args.slice(1), dotnetSpec(sub), st, ctx);
    }
    if (["--info", "--version", "--list-sdks", "--list-runtimes", "list", "sln", "help", "new", "workload", "tool", "dev-certs", "user-secrets", "add", "remove", "nuget"].includes(sub)) {
      const refs = refsVerdict(args, st, ctx, `dotnet ${sub}`);
      if (refs) return refs;
      // `dotnet new install <package>` installs a template package (with post-actions) from a feed.
      if (sub === "new") return /^(?:install|uninstall|update)$/.test(pos[1] || "") || t.some((x) => /^(?:-i|--install|--add-source|--nuget-source)$/.test(x)) ? grey("dotnet new installs a template package") : approve("dotnet new");
      if (sub === "workload" || sub === "dev-certs" || sub === "user-secrets") return /^(?:list|search|--info|--check)$/.test(pos[1] || "") ? approve(`dotnet ${sub} read`) : grey(`dotnet ${sub}`);
      if (sub === "tool") return /^(?:list|search|restore|run)$/.test(pos[1] || "") ? (pos[1] === "run" ? grey("dotnet tool run") : approve(`dotnet tool ${pos[1]}`)) : grey(`dotnet tool ${pos[1] || ""}`);
      if (sub === "nuget") return /^(?:locals|why|verify|list)$/.test(pos[1] || "") ? approve(`dotnet nuget ${pos[1]}`) : grey(`dotnet nuget ${pos[1] || ""}`);
      if (sub === "add" || sub === "remove") return pos[2] && /^package$/i.test(pos[2]) ? grey(`dotnet ${sub} package`) : approve(`dotnet ${sub}`);
      return approve(`dotnet ${sub}`);
    }
    return grey(`dotnet ${sub}`);
  }
  if (n === "bundle" || n === "bundler") {
    if (["install", "check", "list", "show", "outdated", "config", "platform", "lock", "info", "doctor", "exec"].includes(sub)) {
      if (sub === "exec") {
        const innerName = lowerHead(pos[1] || "");
        return ["rspec", "rake", "rubocop", "minitest", "standardrb", "cucumber", "srb", "steep", "rails"].includes(innerName) && !(innerName === "rails" && !/^(?:test|routes|about|stats|notes)$/.test(pos[2] || "")) && !(innerName === "rake" && /db:|deploy|release|publish/.test(pos.slice(2).join(" "))) ? approve(`bundle exec ${innerName}`) : grey(`bundle exec ${innerName}`);
      }
      if (sub === "config" && pos.length > 1 && !/^(?:get|list)$/.test(pos[1])) return grey("bundle config set");
      if (sub === "install" && t.some((x) => x === "--system" || x.startsWith("--path"))) return grey("bundle install --system");
      return approve(`bundle ${sub}`);
    }
    return grey(`bundle ${sub}`);
  }
  if (["rspec", "rubocop", "standardrb", "minitest", "srb", "steep", "phpunit", "pest", "phpstan", "psalm", "php-cs-fixer", "phpcs", "phpcbf", "swiftlint", "swiftformat", "ktlint", "detekt", "shellcheck", "shfmt", "hadolint", "actionlint", "yamllint", "markdownlint", "cspell", "codespell", "typos", "vale", "taplo", "buf", "protolint", "clang-format", "clang-tidy", "cppcheck", "cpplint", "luacheck", "stylua", "selene", "elm-format", "ormolu", "hlint", "credo", "mix", "rebar3", "dialyzer", "sbt", "lein", "clj", "zig", "nim", "crystal", "dune", "opam", "stack", "cabal", "ghc", "julia", "R", "rscript", "lake", "elan", "gleam"].includes(n)) {
    if (n === "rake") return grey("rake");
    // Config files, bootstrap/require files and plugins given by path (rspec -r, phpunit -c, clang-tidy -load).
    const refs = refsVerdict(args, st, ctx, n);
    if (refs) return refs;
    if (["mix", "rebar3", "sbt", "lein", "zig", "nim", "crystal", "dune", "stack", "cabal", "lake", "gleam"].includes(n)) {
      return /^(?:test|compile|build|check|format|fmt|lint|deps\.get|deps\.tree|deps|clean|docs|doc|credo|dialyzer|xref|help|version|--version|tree|outdated|info|list)$/i.test(sub) ? approve(`${n} ${sub}`) : grey(`${n} ${sub}`);
    }
    if (["ghc", "julia", "R", "rscript", "clj", "opam", "elan"].includes(n)) return grey(`${n} runs code`);
    return approve(n);
  }
  if (n === "rake") return /^(?:test|spec|default|lint|rubocop|build)$/.test(sub) || !sub ? approve(`rake ${sub}`) : grey(`rake ${sub}`);
  if (n === "composer") {
    if (["install", "validate", "dump-autoload", "dumpautoload", "show", "info", "outdated", "check-platform-reqs", "diagnose", "licenses", "depends", "why", "prohibits", "why-not", "audit", "status", "test", "lint", "fund", "suggests", "config", "list", "help", "about", "run-script", "run"].includes(sub)) {
      if (sub === "config" && pos.length > 2) return grey("composer config set");
      if (sub === "run-script" || sub === "run") return scriptNameSafe(pos[1] || "") ? approve(`composer run ${pos[1]}`) : grey(`composer run ${pos[1] || ""}`);
      if (sub === "install" && pos.length > 1) return grey("composer install with packages");
      return approve(`composer ${sub}`);
    }
    if (scriptNameSafe(sub)) return approve(`composer ${sub} (script)`);
    return grey(`composer ${sub}`);
  }
  if (n === "brew") {
    if (/^(?:list|ls|info|search|config|doctor|outdated|deps|uses|leaves|--prefix|--cellar|--cache|--repository|--version|commands|desc|log|cat|formulae|casks|services)$/.test(sub)) {
      if (sub === "services" && !/^(?:list|info)$/.test(pos[1] || "")) return grey("brew services control");
      return approve(`brew ${sub}`);
    }
    return grey(`brew ${sub}`);
  }
  if (n === "php") return t[0] === "-l" || t[0] === "--syntax-check" || isVersionOrHelp(args, "php") || t[0] === "-m" || t[0] === "-i" ? approve("php check/info") : grey("php runs code");
  if (n === "swift") return /^(?:build|test|package)$/.test(sub) && !(sub === "package" && /^(?:publish|registry)$/.test(pos[1] || "")) ? approve(`swift ${sub}`) : grey(`swift ${sub}`);
  if (n === "xcodebuild") return t.some((x) => /^-(?:list|showBuildSettings|showsdks|version|showdestinations|showTestPlans)$/.test(x)) || pos.some((x) => /^(?:build|test|build-for-testing|test-without-building|clean|analyze)$/.test(x)) && !pos.some((x) => /^(?:archive|-exportArchive)$/.test(x)) ? approve("xcodebuild") : grey("xcodebuild");
  if (n === "xcrun") return /^(?:--show-sdk-path|--show-sdk-version|--find|simctl|xcodebuild|swift|clang|swiftc|llvm-cov|llvm-profdata|xctrace)$/.test(sub) && !(sub === "simctl" && /^(?:erase|delete|shutdown|boot|install|launch|uninstall|openurl)$/.test(pos[1] || "")) ? approve(`xcrun ${sub}`) : grey(`xcrun ${sub}`);
  if (n === "flutter" || n === "dart") {
    if (["test", "analyze", "format", "doctor", "--version", "pub", "build", "clean", "devices", "config", "create", "gen-l10n", "fix", "compile", "info", "run", "emulators", "precache", "upgrade", "downgrade", "channel"].includes(sub)) {
      if (sub === "pub") return /^(?:get|upgrade|outdated|deps|run|downgrade|cache|global)$/.test(pos[1] || "") && !/^(?:global|publish|add|remove|token|login)$/.test(pos[1] || "") ? (pos[1] === "run" ? grey(`${n} pub run`) : approve(`${n} pub ${pos[1]}`)) : grey(`${n} pub ${pos[1] || ""}`);
      if (["run", "upgrade", "downgrade", "channel", "config", "precache", "emulators"].includes(sub)) return grey(`${n} ${sub}`);
      if (sub === "fix" && !t.includes("--dry-run")) return approve(`${n} fix`);
      return approve(`${n} ${sub}`);
    }
    return grey(`${n} ${sub}`);
  }
  if (n === "java" || n === "javac" || n === "kotlinc" || n === "kotlin" || n === "scala" || n === "groovy" || n === "jshell") {
    return isVersionOrHelp(args, n) || t[0] === "-version" ? approve(`${n} -version`) : grey(`${n} runs/compiles code`);
  }
  if (n === "tsc" || n === "vitest" || n === "jest") return classifyJsDevTool(n, args, st, opts);
  return null;
}
