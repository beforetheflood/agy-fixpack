// make, go, cargo, cmake, ctest, ninja and bazel: strict option allowlists (unknown options are grey) plus
// subcommand/target allowlists; make variable assignments, cmake -D defines and bazel --action_env values are
// checked for toolchain overrides and outside paths. Cargo plugins outside the known set are grey.

import { grey, outsideRef, refsVerdict, envNameVerdict, approve, worst, readPaths, writePaths, PLAIN_WORD } from "./common.mjs";
import { optMap, TOOLCHAIN_FLAG_RE, wsPathVerdict, checkOptValue, parseToolArgs, looksLikePath } from "./toolchains-common.mjs";

const SAFE_MAKE_TARGETS_RE = /^(?:all|build|test|tests|check|lint|fmt|format|typecheck|compile|clean|default|help|install-deps|deps|vet|docs|bench|coverage|ci|verify|dev)$/i;

// make: -f/-C/-I name the makefiles that run; --eval and SHELL/MAKEFLAGS-style overrides swap what runs.
const MAKE_SPEC = {
  short: new Map([
    ...[..."BdeiknpqrRsStwhv"].map((c) => [c, "bool"]),
    ["C", "ws"], ["f", "ws"], ["I", "ws"], ["o", "any"], ["W", "any"], ["j", "optnum"], ["l", "optnum"], ["O", "opt"],
  ]),
  long: optMap({
    bool: "--always-make --environment-overrides --ignore-errors --keep-going --just-print --dry-run --recon --print-data-base --question --no-builtin-rules --no-builtin-variables --silent --quiet --no-silent --stop --no-keep-going --touch --trace --print-directory --no-print-directory --warn-undefined-variables --check-symlink-times --version --help",
    opt: "--output-sync --debug --shuffle",
    optnum: "--jobs --load-average --max-load",
    value: { "--directory": "ws", "--file": "ws", "--makefile": "ws", "--include-dir": "ws", "--old-file": "any", "--assume-old": "any", "--new-file": "any", "--what-if": "any", "--assume-new": "any" },
  }),
  afterDashDash: "positional",
};
const MAKE_RESERVED_VARS_RE = /^(?:SHELL|\.SHELLFLAGS|MAKESHELL|MAKE|MAKEFLAGS|MFLAGS|GNUMAKEFLAGS|MAKEFILES|MAKEOVERRIDES|MAKE_COMMAND|\.RECIPEPREFIX|\.INCLUDE_DIRS|\.LIBPATTERNS)$/i;

/** A build variable set on the command line (`make CC=...`): no expansion syntax, no plugins, no outside paths. */
function buildVarVerdict(name, value, st, ctx, label) {
  if (MAKE_RESERVED_VARS_RE.test(name)) return grey(`${label} ${name}= changes how the build runs commands`);
  if (/[$`;|&<>()\n]/.test(value)) return grey(`${label} ${name}= value is expanded by the build (${value})`);
  if (TOOLCHAIN_FLAG_RE.test(value)) return grey(`${label} ${name}= loads a compiler plugin or swaps toolchain parts`);
  const hit = outsideRef(value, st, ctx);
  return hit !== null ? grey(`${label} ${name}= refers to a path outside the workspace (${hit})`) : null;
}

// go: -exec/-toolexec/-vettool run other programs, -overlay/-modfile/-C pick inputs, -o/-*profile write files.
const goTools = (w, st, ctx, label) => (/(?:^|[\s'"=])-{1,2}(?:extld|extar|toolexec|importcfg|embedcfg|installsuffix)(?:[=\s'"]|$)/.test(w.text) ? grey(`${label} swaps the linker or build tools`) : refsVerdict([w], st, ctx, label));
const GO_BUILD = {
  opt: "-a -n -x -v -race -msan -asan -cover -trimpath -work -modcacherw -buildvcs -json",
  value: {
    "-p": "any", "-tags": "any", "-mod": "any", "-gcflags": goTools, "-ldflags": goTools, "-asmflags": goTools, "-buildmode": "any",
    "-compiler": (w) => (/^(?:gc|gccgo)$/.test(w.text) ? null : grey(`go -compiler ${w.text}`)), "-covermode": "any", "-coverpkg": "any",
    "-o": "out", "-pgo": (w, st, ctx, label) => (/^(?:auto|off)$/.test(w.text) ? null : wsPathVerdict(w, st, ctx, label)),
    "-modfile": "ws", "-overlay": "ws", "-installsuffix": "any",
  },
};
const goSpec = (extra) => ({
  long: optMap({ opt: `${GO_BUILD.opt} ${extra.opt || ""}`, value: { ...GO_BUILD.value, ...(extra.value || {}) } }),
  singleDash: true,
  prefix: [[/^--?test\.[\w.]+(?:=([\s\S]*))?$/, "opt"]],
});
const GO_SPECS = {
  build: goSpec({}),
  test: goSpec({
    opt: "-short -failfast -benchmem -fullpath -c -i",
    value: {
      "-run": "any", "-bench": "any", "-skip": "any", "-count": "any", "-cpu": "any", "-parallel": "any", "-timeout": "any",
      "-benchtime": "any", "-shuffle": "any", "-list": "any", "-fuzz": "any", "-fuzztime": "any", "-fuzzminimizetime": "any",
      "-vet": "any", "-memprofilerate": "any", "-blockprofilerate": "any", "-mutexprofilefraction": "any", "-coverprofile": "out",
      "-cpuprofile": "out", "-memprofile": "out", "-blockprofile": "out", "-mutexprofile": "out", "-trace": "out", "-outputdir": "out",
      "-args": "rest",
    },
  }),
  vet: goSpec({ value: { "-c": "any" } }),
  list: goSpec({ opt: "-m -u -e -deps -test -find -compiled -export -retracted -reuse -versions", value: { "-f": "any" } }),
  fmt: { long: optMap({ opt: "-n -x", value: { "-mod": "any" } }), singleDash: true },
};

// cargo: --config/-Z override any setting (rustc wrapper, linker, runner); --manifest-path/-C pick another project.
const cargoTarget = (w, st, ctx, label) => (/[\\/]|\.json$/i.test(w.text) ? wsPathVerdict(w, st, ctx, label) : null);
const CARGO_SPEC = {
  short: new Map([...[..."vqrdnhV"].map((c) => [c, "bool"]), ["p", "any"], ["F", "any"], ["j", "any"], ["e", "any"], ["i", "any"], ["C", "ws"]]),
  long: optMap({
    bool: [
      "--verbose --quiet --release --all-targets --all-features --no-default-features --workspace --all --lib --bins --examples",
      "--tests --benches --doc --no-run --no-fail-fast --frozen --locked --offline --keep-going --future-incompat-report",
      "--ignore-rust-version --no-deps --document-private-items --check --fix --allow-dirty --allow-staged --allow-no-vcs",
      "--dry-run --duplicates --no-dedupe --recursive --aggressive --list --dev --build --help --version --all-features",
    ].join(" "),
    opt: "--timings",
    value: {
      "--package": "any", "--bin": "any", "--example": "any", "--test": "any", "--bench": "any", "--exclude": "any",
      "--features": "any", "--target": cargoTarget, "--target-dir": "out", "--artifact-dir": "out", "--out-dir": "out",
      "--jobs": "any", "--profile": "any", "--manifest-path": "ws", "--lockfile-path": "ws", "--message-format": "any",
      "--color": "any", "--format-version": "any", "--filter-platform": "any", "--edges": "any", "--invert": "any",
      "--depth": "any", "--prefix": "any", "--charset": "any", "--format": "any", "--precise": "any", "--limit": "any",
    },
  }),
};
const CARGO_BUILTIN = new Set(["test", "check", "build", "b", "c", "t", "clippy", "fmt", "doc", "d", "tree", "metadata", "bench", "fetch", "update", "generate-lockfile", "locate-project", "pkgid", "verify-project", "version", "help", "search", "clean", "remove", "rm", "add"]);
const CARGO_PLUGINS = new Set(["nextest", "audit", "deny", "outdated", "udeps", "expand", "llvm-cov", "tarpaulin", "machete", "msrv", "semver-checks", "hack", "miri", "insta", "make", "watch"]);

// cmake: -S/-B/-C and source/build directories must be the workspace's; -D values that name a toolchain file,
// compiler, launcher or emulator swap what runs during the build.
function cmakeDefine(w, st, ctx) {
  const m = /^([A-Za-z_][\w.+-]*)(?::[A-Za-z]+)?=([\s\S]*)$/.exec(w.text);
  if (!m) return grey(`cmake -D ${w.text} is not NAME=VALUE`);
  const [, name, value] = m;
  if (/^CMAKE_INSTALL_/i.test(name)) return null;
  if (/LAUNCHER$/i.test(name)) return /^(?:ccache|sccache|distcc|icecc|buildcache)$/i.test(value) ? null : grey(`cmake -D${name} wraps every compiler call (${value})`);
  if (/(?:EMULATOR|_COMMAND|_HOOK)$/i.test(name)) return grey(`cmake -D${name} names a program to run`);
  if (/(?:COMPILER|LINKER|_AR|_RANLIB|MAKE_PROGRAM|_EXECUTABLE|TOOLCHAIN_FILE)$/i.test(name) && /[\s;]/.test(value)) return grey(`cmake -D${name} with several words`);
  if (TOOLCHAIN_FLAG_RE.test(value)) return grey(`cmake -D${name} loads a compiler plugin or swaps toolchain parts`);
  const hit = outsideRef(value, st, ctx);
  return hit !== null ? grey(`cmake -D${name} refers to a path outside the workspace (${hit})`) : null;
}
const CMAKE_CONFIGURE_SPEC = {
  long: optMap({
    bool: "--fresh --log-context --debug-output --debug-trycompile --debug-find --trace --trace-expand --warn-uninitialized --warn-unused-vars --no-warn-unused-cli --check-system-vars --compile-no-warning-as-error -N -L -LA -LH -LAH --version --help",
    opt: "--list-presets",
    value: { "--log-level": "any", "--loglevel": "any", "--trace-format": "any", "--trace-source": "any", "--trace-redirect": "out", "--graphviz": "out", "--toolchain": "ws", "--install-prefix": "any", "--preset": "any", "--profiling-output": "out", "--profiling-format": "any" },
  }),
  prefix: [[/^-S([\s\S]*)$/, "ws"], [/^-B([\s\S]*)$/, "ws"], [/^-G([\s\S]*)$/, "any"], [/^-A([\s\S]*)$/, "any"], [/^-T([\s\S]*)$/, "any"], [/^-D([\s\S]*)$/, cmakeDefine], [/^-U([\s\S]*)$/, "any"], [/^-C([\s\S]*)$/, "ws"], [/^-W[\w=-]+$/, "bool"]],
};
const CMAKE_BUILD_SPEC = {
  long: optMap({ bool: "--clean-first --verbose -v", optnum: "-j --parallel", value: { "--target": "any", "-t": "any", "--config": "any", "--preset": "any", "--resolve-package-references": "any" } }),
  prefix: [[/^-j\d+$/, "bool"]],
};
const CMAKE_INSTALL_SPEC = { long: optMap({ bool: "--strip --verbose -v", value: { "--prefix": "out", "--config": "any", "--component": "any", "--default-directory-permissions": "any" } }) };
export const CTEST_SPEC = {
  long: optMap({
    bool: "--output-on-failure -V -VV --verbose --extra-verbose -Q --quiet --rerun-failed -N --schedule-random --stop-on-failure --progress --no-compress-output --print-labels -U --union --no-label-summary --no-subproject-summary --force-new-ctest-process --version --help",
    opt: "--show-only",
    optnum: "-j --parallel",
    value: {
      "--test-dir": "ws", "-R": "any", "--tests-regex": "any", "-E": "any", "--exclude-regex": "any", "-L": "any", "--label-regex": "any",
      "-LE": "any", "--label-exclude": "any", "-I": "any", "-C": "any", "--build-config": "any", "--timeout": "any", "--repeat": "any",
      "--repeat-until-fail": "any", "-O": "out", "--output-log": "out", "--output-junit": "out", "--no-tests": "any",
      "--test-output-size-passed": "any", "--test-output-size-failed": "any", "--test-output-truncation": "any", "--preset": "any",
      "--max-width": "any", "--stop-time": "any", "--resource-spec-file": "ws", "--test-load": "any",
    },
  }),
  prefix: [[/^-j\d+$/, "bool"]],
};
const NINJA_TOOLS_RE = /^(?:targets|query|commands|compdb|deps|graph|clean|cleandead|recompact|restat|inputs|missingdeps|rules|list)$/;
export const NINJA_SPEC = {
  long: optMap({ bool: "-n -v --verbose --quiet --version -h --help", value: { "-C": "ws", "-f": "ws", "-j": "any", "-k": "any", "-l": "any", "-d": "any", "-w": "any", "-t": (w) => (NINJA_TOOLS_RE.test(w.text) ? null : grey(`ninja -t ${w.text}`)) } }),
  prefix: [[/^-C(.+)$/, "ws"], [/^-f(.+)$/, "ws"], [/^-j(\d+)$/, "any"], [/^-k(\d+)$/, "any"], [/^-l([\d.]+)$/, "any"], [/^-t(.+)$/, (w) => (NINJA_TOOLS_RE.test(w.text) ? null : grey(`ninja -t ${w.text}`))]],
};

// bazel: --run_under, --bazelrc, --override_repository, --action_env, startup options, ... are not L1.
const bazelEnv = (w, st, ctx, label) => {
  const m = /^([A-Za-z_]\w*)(?:=([\s\S]*))?$/.exec(w.text);
  if (!m) return grey(`${label} ${w.text}`);
  return envNameVerdict(m[1], m[2] || "", st, ctx) || refsVerdict([w], st, ctx, label);
};
const BAZEL_BOOL = new Set(["keep_going", "verbose_failures", "cache_test_results","build_tests_only", "check_up_to_date", "announce_rc", "sandbox_debug", "build", "show_timestamps", "show_progress", "show_loading_progress", "stamp", "subcommands", "verbose_explanations", "test_verbose_timeout_warnings", "test_keep_going", "build_runfile_links", "implicit_deps", "tool_deps", "host_deps", "infer_universe_scope"]);
const BAZEL_VALUES = {
  config: "any", compilation_mode: "any", test_output: "any", jobs: "any", test_filter: "any", test_tag_filters: "any",
  build_tag_filters: "any", test_timeout: "any", test_size_filters: "any", test_lang_filters: "any", runs_per_test: "any",
  flaky_test_attempts: "any", color: "any", curses: "any", show_result: "any", output: "any", test_summary: "any",
  test_arg: "refs", test_sharding_strategy: "any", local_test_jobs: "any", explain: "out", profile: "out", features: "any",
  strip: "any", cpu: "any", platforms: "any", copt: "refs", cxxopt: "refs", conlyopt: "refs", linkopt: "refs",
  host_copt: "refs", define: "refs", test_env: bazelEnv, output_groups: "any", aspects: "any", order_output: "any",
  universe_scope: "any",
};
export function classifyBazel(n, args, st, opts) {
  const ctx = opts.ctx;
  const positionals = [];
  for (let k = 0; k < args.length; k += 1) {
    const w = args[k];
    const x = w.text;
    if (x === "--") { positionals.push(...args.slice(k + 1)); break; }
    if (!x.startsWith("-")) { positionals.push(w); continue; }
    if (/^-[ks]$/.test(x)) continue;
    if (x === "-c" || x === "-j") { if (!args[k + 1]) return grey(`${n} ${x} without a value`); k += 1; continue; }
    const m = /^--([\w@/:.-]+?)(?:=([\s\S]*))?$/.exec(x);
    if (!m) return grey(`${n} ${x} is not on the L1 option list`);
    const [, rawName, glued] = m;
    // User-defined build settings are labels: --//pkg:flag=value, --@repo//pkg:flag.
    if (/^(?:\/\/|@)/.test(rawName)) { const v = refsVerdict([w], st, ctx, n); if (v) return v; continue; }
    const name = !BAZEL_BOOL.has(rawName) && !(rawName in BAZEL_VALUES) && /^no/.test(rawName) ? rawName.slice(2) : rawName;
    if (BAZEL_BOOL.has(name)) { if (glued !== undefined && !/^(?:true|false|yes|no|1|0)$/i.test(glued)) return grey(`${n} --${name}=${glued}`); continue; }
    const kind = BAZEL_VALUES[name];
    if (kind === undefined || name !== rawName) return grey(`${n} --${rawName} is not on the L1 option list`);
    const value = glued !== undefined ? { ...w, text: glued, raw: glued } : args[k + 1];
    if (!value) return grey(`${n} --${name} without a value`);
    if (glued === undefined) k += 1;
    const v = checkOptValue(kind, value, st, ctx, `${n} --${name}`);
    if (v) return v;
  }
  const sub = (positionals[0]?.text || "").toLowerCase();
  if (!/^(?:build|test|query|cquery|aquery|info|version|help|coverage|fetch|sync)$/.test(sub)) return grey(`${n} ${sub}`);
  // Target labels (//pkg:target, @repo//x, :local, -//excluded/...) are not filesystem paths.
  const paths = positionals.slice(1).filter((w) => !/^-?(?:\/\/|@|:)/.test(w.text));
  return refsVerdict(paths, st, ctx, n) || approve(`${n} ${sub}`);
}

export function classifyCmake(args, st, opts) {
  const ctx = opts.ctx;
  const t = args.map((w) => w.text);
  if (t.includes("-P")) return grey("cmake -P runs a script");
  const e = t.indexOf("-E");
  if (e >= 0) {
    // `cmake -E <tool>`: only a few side-effect-free / read / workspace-write tools are L1.
    const tool = (t[e + 1] || "").toLowerCase();
    const targs = args.slice(e + 2).filter((w) => !w.text.startsWith("-"));
    if (["echo", "echo_append", "capabilities", "sleep", "true", "false", "environment"].includes(tool)) return tool === "environment" ? grey("cmake -E environment dumps the environment") : approve(`cmake -E ${tool}`);
    if (["cat", "md5sum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "compare_files"].includes(tool)) return worst(approve(`cmake -E ${tool}`), readPaths(targs, st, ctx, "read"));
    if (["make_directory", "touch", "touch_nocreate"].includes(tool)) return worst(approve(`cmake -E ${tool}`), writePaths(targs, st, ctx));
    return grey(`cmake -E ${tool}`);
  }
  if (t[0] === "--build" || t[0] === "--install") {
    const mode = t[0];
    let rest = args.slice(1);
    // `cmake --build --preset x` names no directory.
    if (rest[0] && !rest[0].text.startsWith("-")) {
      const v = wsPathVerdict(rest[0], st, ctx, `cmake ${mode} directory`);
      if (v) return v;
      rest = rest.slice(1);
    }
    const r = parseToolArgs(rest, mode === "--build" ? CMAKE_BUILD_SPEC : CMAKE_INSTALL_SPEC, st, ctx, `cmake ${mode}`);
    if (r.verdict) return r.verdict;
    if (r.positionals.length) return grey(`cmake ${mode} with extra arguments`);
    return refsVerdict(r.passthrough, st, ctx, `cmake ${mode}`) || approve(`cmake ${mode}`);
  }
  if (t[0] === "--workflow") {
    const r = parseToolArgs(args.slice(1), { long: optMap({ bool: "--fresh", opt: "--list-presets", value: { "--preset": "any" } }) }, st, ctx, "cmake --workflow");
    return r.verdict || (r.positionals.length ? grey("cmake --workflow with extra arguments") : approve("cmake --workflow"));
  }
  const r = parseToolArgs(args, CMAKE_CONFIGURE_SPEC, st, ctx, "cmake");
  if (r.verdict) return r.verdict;
  for (const w of [...r.positionals, ...r.passthrough]) { const v = wsPathVerdict(w, st, ctx, "cmake source/build directory"); if (v) return v; }
  return approve("cmake");
}

export function classifyCargo(args, st, opts) {
  const ctx = opts.ctx;
  let a = args;
  if (a[0] && /^\+[\w.-]+$/.test(a[0].text)) a = a.slice(1);
  const head = parseToolArgs(a, { ...CARGO_SPEC, stopAt: true }, st, ctx, "cargo");
  if (head.verdict) return head.verdict;
  const sub = (head.positionals[0]?.text || "").toLowerCase();
  const rest = head.passthrough;
  if (CARGO_BUILTIN.has(sub)) {
    if (sub === "add") return grey("cargo add new dependency");
    const r = parseToolArgs(rest, CARGO_SPEC, st, ctx, `cargo ${sub}`);
    if (r.verdict) return r.verdict;
    return refsVerdict([...r.positionals, ...r.passthrough], st, ctx, `cargo ${sub}`) || approve(`cargo ${sub}`);
  }
  if (CARGO_PLUGINS.has(sub)) {
    // Third-party subcommands have their own options; settings overrides and outside paths are still not L1.
    const wrest = rest.map((w) => w.text);
    if (wrest.some((x) => /^(?:--config(?:=|$)|-Z)/.test(x))) return grey(`cargo ${sub} with a configuration override`);
    if (sub === "watch") {
      for (let k = 0; k < rest.length; k += 1) {
        const x = wrest[k];
        if (/^(?:-s|--shell)(?:=|$)|^-s./.test(x)) return grey("cargo watch --shell runs a shell command");
        const ex = /^(?:-x|--exec)(?:=([\s\S]*))?$|^-x([\s\S]+)$/.exec(x);
        if (ex) {
          const value = ex[1] ?? ex[2] ?? wrest[k + 1];
          if (ex[1] === undefined && ex[2] === undefined) k += 1;
          if (!value) return grey("cargo watch -x without a command");
          const inner = classifyCargo(value.split(/\s+/).filter(Boolean).map(PLAIN_WORD), st, opts);
          if (inner.verdict !== "approve") return inner;
        }
      }
    }
    return refsVerdict(rest, st, ctx, `cargo ${sub}`) || approve(`cargo ${sub}`);
  }
  return grey(`cargo ${sub}`);
}

export function classifyGo(args, st, opts) {
  const ctx = opts.ctx;
  let a = args;
  // `-C dir` is only accepted as the very first flag.
  const c0 = /^--?C(?:=([\s\S]*))?$/.exec(a[0]?.text || "");
  if (c0) {
    const dir = c0[1] !== undefined ? { ...a[0], text: c0[1], raw: c0[1] } : a[1];
    const v = wsPathVerdict(dir, st, ctx, "go -C");
    if (v) return v;
    a = a.slice(c0[1] !== undefined ? 1 : 2);
  }
  const sub = (a[0]?.text || "").toLowerCase();
  if (a[0] && a[0].text.startsWith("-")) return grey(`go ${a[0].text} before the subcommand`);
  const rest = a.slice(1);
  if (GO_SPECS[sub]) {
    const r = parseToolArgs(rest, GO_SPECS[sub], st, ctx, `go ${sub}`);
    if (r.verdict) return r.verdict;
    for (const w of r.positionals) {
      // Package patterns: ./..., ./cmd/x, example.com/mod/pkg; directories and .go files must be the workspace's.
      const p = w.text.replace(/[\\/]\.\.\.$/, "") || ".";
      if (looksLikePath(w.text) || /\.go$/i.test(w.text) || w.text === "...") {
        const v = wsPathVerdict({ ...w, text: p === "..." ? "." : p, raw: p }, st, ctx, `go ${sub} package`);
        if (v) return v;
      }
    }
    return refsVerdict(r.passthrough, st, ctx, `go ${sub}`) || approve(`go ${sub}`);
  }
  const pos = rest.filter((w) => !w.text.startsWith("-")).map((w) => w.text);
  const refs = () => refsVerdict(rest, st, ctx, `go ${sub}`);
  if (["version", "doc", "help", "work", "fix"].includes(sub)) return refs() || approve(`go ${sub}`);
  if (sub === "tool") return /^(?:cover|pprof|vet|nm|objdump|trace|dist)$/.test(pos[0] || "") ? refs() || approve(`go tool ${pos[0]}`) : grey(`go tool ${pos[0] || ""}`);
  if (sub === "env") return rest.some((w) => w.text === "-w" || w.text === "-u") ? grey("go env -w") : approve("go env");
  if (sub === "mod") return /^(?:tidy|download|graph|verify|why|edit|vendor|init)$/.test(pos[0] || "") ? refs() || approve(`go mod ${pos[0]}`) : grey(`go mod ${pos[0] || ""}`);
  return grey(`go ${sub}`);
}

export function classifyMake(n, args, st, opts) {
  const ctx = opts.ctx;
  if (args.some((w) => /^--eval(?:=|$)|^-E/.test(w.text))) return grey(`${n} --eval runs extra makefile code`);
  const r = parseToolArgs(args, MAKE_SPEC, st, ctx, n);
  if (r.verdict) return r.verdict;
  const targets = [];
  for (const w of r.positionals) {
    const asg = /^([A-Za-z_.][\w.-]*)\s*(?:::?=|[+?!]?=)([\s\S]*)$/.exec(w.text);
    if (asg) { const v = buildVarVerdict(asg[1], asg[2], st, ctx, n); if (v) return v; continue; }
    targets.push(w.text);
  }
  if (["-n", "--dry-run", "--just-print", "--recon"].some((f) => r.seen.has(f))) return approve("make dry-run");
  if (targets.every((x) => SAFE_MAKE_TARGETS_RE.test(x) || /^(?:test|build|lint|check|fmt)[-_:]\w+$/i.test(x))) return approve(`make ${targets.join(" ")}`.trim());
  return grey(`make ${targets.join(" ")}`);
}
