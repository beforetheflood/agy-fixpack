// gradle, mvn, dotnet and msbuild option specs: strict option allowlists; -D/-P/-p:/-property: values are checked
// for toolchain overrides and outside paths. The task/phase/subcommand checks live in classifyToolchain.

import { grey, outsideRef, envNameVerdict, refsVerdict, approve } from "./common.mjs";
import { TOOLCHAIN_FLAG_RE, optMap, parseToolArgs, wsPathVerdict } from "./toolchains-common.mjs";

// gradle: init scripts and the Gradle user home (init.d) run code outside the project; org.gradle.* / JVM system
// properties swap the JVM, its arguments or agents.
function jvmPropVerdict(label, greyRe) {
  return (w, st, ctx) => {
    const m = /^([^=]+)(?:=([\s\S]*))?$/.exec(w.text);
    if (!m) return grey(`${label} ${w.text}`);
    if (greyRe.test(m[1])) return grey(`${label} ${m[1]} changes the build JVM or its configuration`);
    if (TOOLCHAIN_FLAG_RE.test(m[2] || "") || /-(?:javaagent|agentpath|agentlib)\b/.test(m[2] || "")) return grey(`${label} ${m[1]} loads an agent or plugin`);
    const hit = outsideRef(m[2] || "", st, ctx);
    return hit !== null ? grey(`${label} ${m[1]} refers to a path outside the workspace (${hit})`) : null;
  };
}
const GRADLE_SYS_PROP = jvmPropVerdict("gradle -D", /^(?:org\.gradle\.|gradle\.|java\.|jdk\.|javax\.|sun\.|user\.home$|https?\.proxy|socksProxy)/i);
const GRADLE_PROJECT_PROP = jvmPropVerdict("gradle -P", /^(?:org\.gradle\.|systemProp\.)/i);
export const GRADLE_SPEC = {
  long: optMap({
    bool: [
      "-q --quiet -i --info -d --debug -w --warn -s --stacktrace -S --full-stacktrace -m --dry-run -t --continuous",
      "--offline --refresh-dependencies -U --build-cache --no-build-cache --configuration-cache --no-configuration-cache",
      "--parallel --no-parallel --continue --rerun-tasks --rerun --status --stop --daemon --no-daemon --profile --no-scan",
      "--watch-fs --no-watch-fs --write-locks --fail-fast --all --version -v --help -h --no-rebuild -a --debug-jvm",
    ].join(" "),
    value: {
      "--max-workers": "any", "--console": "any", "--warning-mode": "any", "--priority": "any", "--configuration-cache-problems": "any",
      "-x": "any", "--exclude-task": "any", "--update-locks": "any", "--dependency-verification": "any", "-F": "any",
      "--include-build": "ws", "-p": "ws", "--project-dir": "ws", "-b": "ws", "--build-file": "ws", "-c": "ws", "--settings-file": "ws",
      "--project-cache-dir": "out", "--tests": "any", "--configuration": "any", "--dependency": "any", "--task": "any",
      "--system-prop": GRADLE_SYS_PROP, "--project-prop": GRADLE_PROJECT_PROP,
    },
  }),
  prefix: [[/^-D([\s\S]*)$/, GRADLE_SYS_PROP], [/^-P([\s\S]*)$/, GRADLE_PROJECT_PROP]],
};

// mvn: settings/toolchains files choose repositories and JDKs; extension class paths and JVM properties load code.
const MVN_DEFINE = jvmPropVerdict("mvn -D", /^(?:maven\.ext\.class\.path|maven\.home|exec\.|java\.|jdk\.|javax\.|sun\.|user\.home$)/i);
export const MVN_SPEC = {
  long: optMap({
    bool: "-q --quiet -X --debug -e --errors -B --batch-mode -ntp --no-transfer-progress -o --offline -U --update-snapshots -nsu --no-snapshot-updates -fae --fail-at-end -ff --fail-fast -fn --fail-never -N --non-recursive -am --also-make -amd --also-make-dependents -C --strict-checksums -c --lax-checksums -V --show-version -v --version -h --help",
    opt: "--color",
    value: { "-pl": "any", "--projects": "any", "-rf": "any", "--resume-from": "any", "--threads": "any", "--activate-profiles": "any", "-f": "ws", "--file": "ws", "-l": "out", "--log-file": "out", "--define": MVN_DEFINE, "-b": "any", "--builder": "any" },
  }),
  prefix: [[/^-D([\s\S]*)$/, MVN_DEFINE], [/^-P([\s\S]*)$/, "any"], [/^-T([\s\S]*)$/, "any"]],
};

// dotnet / msbuild: project files, run settings and logger/adapter paths must be the workspace's; properties that
// name build events, commands or tool paths run programs.
function msbuildProp(w, st, ctx) {
  for (const m of w.text.matchAll(/(?:^|[;,])\s*([\w.]+)\s*=/g)) {
    if (/(?:Event|Command|RunArguments|ToolExe|ToolPath|ToolsPath|TaskAssembly|AssemblyFile|HostPath)$/i.test(m[1])) return grey(`msbuild property ${m[1]} runs or swaps a program`);
  }
  const hit = outsideRef(w.text, st, ctx);
  return hit !== null ? grey(`msbuild property refers to a path outside the workspace (${hit})`) : null;
}
function dotnetEnv(w, st, ctx, label) {
  const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(w.text);
  if (!m) return grey(`${label} ${w.text}`);
  return envNameVerdict(m[1], m[2], st, ctx) || refsVerdict([w], st, ctx, label);
}
export const MSBUILD_PREFIX = [
  [/^[-/](?:p|property):([\s\S]+)$/i, msbuildProp],
  [/^[-/](?:t|target):([\s\S]+)$/i, "any"],
  [/^[-/](?:bl|binarylogger):([\s\S]+)$/i, "out"],
  [/^[-/](?:clp|consoleloggerparameters):([\s\S]+)$/i, "any"],
  [/^[-/](?:warnaserror|warnnotaserror|nowarn|warnasmessage)[:=]([\s\S]+)$/i, "any"],
  [/^[-/](?:m|maxcpucount)(?::\d+)?$/i, "bool"],
  [/^[-/](?:v|verbosity):\w+$/i, "bool"],
  [/^[-/](?:nologo|restore|graph|ds|detailedsummary|warnaserror|err|nr(?::\w+)?|nodereuse(?::\w+)?|tl(?::\w+)?|terminallogger(?::\w+)?|bl|binarylogger|noconlog|noconsolelogger|interactive(?::\w+)?)$/i, "bool"],
];
export function dotnetSpec(sub) {
  return {
    long: optMap({
      bool: "--no-restore --no-build --no-dependencies --nologo --force --interactive --self-contained --sc --no-self-contained --use-current-runtime --ucr --disable-parallel --no-cache --no-http-cache --ignore-failed-sources --locked-mode --force-evaluate --list-tests -t --blame --blame-crash --blame-hang --no-incremental --verify-no-changes --include-generated --disable-build-servers --include-symbols --include-source --serviceable --tl --folder",
      value: {
        "-c": "any", "--configuration": "any", "-f": "any", "--framework": "any", "-r": "any", "--runtime": "any", "-a": "refs",
        "--arch": "any", "--os": "any", "-o": "out", "--output": "out", "-v": "any", "--verbosity": "any", "--filter": "any",
        "-l": "refs", "--logger": "refs", "--results-directory": "out", "-d": "out", "--diag": "out", "--collect": "any",
        "--test-adapter-path": "ws", "--blame-crash-dump-type": "any", "--blame-hang-timeout": "any", "--blame-hang-dump-type": "any",
        "-e": dotnetEnv, "--environment": dotnetEnv, "--settings": "ws", "-s": sub === "test" ? "ws" : "grey",
        "--packages": "out", "--property": msbuildProp, "--version-suffix": "any", "--project": "ws", "--severity": "any",
        "--include": "any", "--exclude": "any", "--report": "out", "--binarylog": "out", "--artifacts-path": "out",
        "--lock-file-path": "ws", "-m": "any", "--maxcpucount": "any",
      },
    }),
    prefix: MSBUILD_PREFIX,
  };
}

/** Option-checked `dotnet <sub>` / `msbuild`: positionals are project/solution/assembly paths in the workspace. */
export function classifyDotnetBuild(label, args, spec, st, ctx) {
  if (args.some((w) => w.text.startsWith("@"))) return grey(`${label} reads a response file`);
  const r = parseToolArgs(args, spec, st, ctx, label);
  if (r.verdict) return r.verdict;
  for (const w of r.positionals) { const v = wsPathVerdict(w, st, ctx, `${label} project`); if (v) return v; }
  return refsVerdict(r.passthrough, st, ctx, label) || approve(label);
}
