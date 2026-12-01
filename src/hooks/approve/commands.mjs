// L0 (hard deny) and L1 (deterministic auto-approve) classification of shell commands for run_command.
// Everything not provably safe is "grey" and is escalated to L2 (LLM judge) or handed back to agy's native policy.
//
// Verdict vocabulary: "deny" (L0) > "grey" (needs L2/native) > "approve" (L1).

import { parseShell, SUB_PLACEHOLDER } from "./shell-parse.mjs";
import { classifyPathAccess, resolvePath, isInWorkspace, isHostCredential, isWorkspaceSecret, expandHomeAndEnv, realpathMaybe } from "./paths.mjs";

const RANK = { approve: 0, grey: 1, deny: 2 };

export function worst(a, b) {
  if (!a) return b;
  if (!b) return a;
  return RANK[b.verdict] > RANK[a.verdict] ? b : a;
}

const approve = (reason) => ({ verdict: "approve", reason, layer: "L1" });
const grey = (reason) => ({ verdict: "grey", reason, layer: "L2" });
const deny = (reason) => ({ verdict: "deny", reason, layer: "L0" });

// ---------------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------------

const PRIV_ESC = new Set(["sudo", "su", "doas", "pkexec", "runas", "gsudo", "sudo.exe", "runas.exe"]);
const SHELLS_POSIX = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash", "busybox"]);
const SHELLS_PWSH = new Set(["pwsh", "powershell", "powershell_ise"]);
const INTERPRETERS = new Set([
  ...SHELLS_POSIX, ...SHELLS_PWSH, "cmd", "python", "python3", "py", "node", "deno", "bun", "perl", "ruby", "php",
  "iex", "invoke-expression", "osascript", "lua",
]);
const NET_FETCH = new Set([
  "curl", "wget", "invoke-webrequest", "iwr", "invoke-restmethod", "irm", "http", "https", "xh", "aria2c", "fetch",
  "certutil", "bitsadmin", "start-bitstransfer",
]);
const NET_CAPABLE = new Set([...NET_FETCH, "nc", "ncat", "netcat", "telnet", "socat", "ssh", "scp", "sftp", "rsync", "ftp", "test-netconnection"]);
const DB_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "sqlcmd", "mongosh", "mongo", "redis-cli", "clickhouse-client", "cqlsh"]);

const SSRF_RE = /(?:^|[^a-z0-9.])(?:169\.254\.169\.254|169\.254\.170\.2|fd00:ec2::254|100\.100\.100\.200|metadata\.google\.internal|metadata\.goog)(?:[:/\]]|$)/i;

// Env assignments that hijack every later process (hard deny) or alter interpreter behaviour (grey).
const ENV_DENY = new Set(["LD_PRELOAD", "DYLD_INSERT_LIBRARIES"]);
const ENV_GREY = new Set([
  "LD_LIBRARY_PATH", "LD_AUDIT", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH",
  "PYTHONSTARTUP", "PYTHONHOME", "RUBYOPT", "RUBYLIB", "PERL5OPT", "PERL5LIB", "BASH_ENV", "ENV", "PROMPT_COMMAND",
  "ZDOTDIR", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
  "GIT_ASKPASS", "SSH_ASKPASS", "PATH", "PSMODULEPATH", "COMSPEC", "SHELL", "EDITOR", "VISUAL", "PAGER", "GIT_PAGER",
  "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "NPM_CONFIG_REGISTRY", "PIP_INDEX_URL", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
]);
// Toolchain settings read from the environment: they swap the shell, compiler wrapper, linker, runner, JVM or package
// source, or inject options (GOFLAGS=-toolexec=..., MAKEFLAGS=--eval=..., PYTEST_ADDOPTS=-p ...).
const TOOLCHAIN_ENV_GREY_RE = new RegExp("^(?:" + [
  "NPM_CONFIG_\\w+", "YARN_\\w+", "BUN_CONFIG_\\w+", "MAKEFLAGS", "MFLAGS", "GNUMAKEFLAGS", "MAKEFILES", "GOFLAGS",
  "GOTOOLCHAIN", "GOENV", "GOROOT", "GOPROXY", "GONOSUMDB", "GONOSUMCHECK", "GOSUMDB", "GOINSECURE", "RUSTC_WRAPPER",
  "RUSTC_WORKSPACE_WRAPPER", "RUSTC", "RUSTDOC", "CARGO_BUILD_\\w+", "CARGO_TARGET_\\w+_(?:RUNNER|LINKER)", "CARGO_HOME",
  "CARGO_REGISTRIES_\\w+", "CARGO_REGISTRY_\\w+", "CARGO_SOURCE_\\w+", "CARGO_ENCODED_RUSTFLAGS", "PYTEST_ADDOPTS",
  "PYTEST_PLUGINS", "PIP_\\w+", "UV_\\w+", "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS", "JAVA_OPTS", "JAVA_HOME",
  "GRADLE_OPTS", "GRADLE_USER_HOME", "MAVEN_OPTS", "MAVEN_ARGS", "DOTNET_STARTUP_HOOKS", "DOTNET_ADDITIONAL_DEPS",
  "DOTNET_ROOT", "CORECLR_PROFILER\\w*", "CORECLR_ENABLE_PROFILING", "COR_PROFILER\\w*", "COR_ENABLE_PROFILING",
  "MSBUILDEXTENSIONSPATH", "CCACHE_PREFIX",
].join("|") + ")$");
// Harmless switches inside the families above (progress bars, immutable installs, caching, prompts).
const TOOLCHAIN_ENV_OK = new Set([
  "YARN_ENABLE_IMMUTABLE_INSTALLS", "YARN_ENABLE_PROGRESS_BARS", "YARN_ENABLE_TELEMETRY", "YARN_ENABLE_INLINE_BUILDS",
  "YARN_ENABLE_COLORS", "YARN_ENABLE_HYPERLINKS", "PIP_DISABLE_PIP_VERSION_CHECK", "PIP_NO_INPUT", "PIP_NO_CACHE_DIR",
  "PIP_QUIET", "PIP_PROGRESS_BAR", "UV_NO_CACHE", "UV_FROZEN", "UV_LOCKED", "UV_NO_SYNC", "UV_OFFLINE", "UV_NO_PROGRESS",
  "UV_COMPILE_BYTECODE", "UV_LINK_MODE", "NPM_CONFIG_FUND", "NPM_CONFIG_AUDIT", "NPM_CONFIG_LOGLEVEL", "NPM_CONFIG_YES",
  "NPM_CONFIG_UPDATE_NOTIFIER", "NPM_CONFIG_PROGRESS",
]);
// Compiler/tool selections: a bare program name is a PATH lookup like any command; a path must be the workspace's.
const TOOL_ENV_PATHCHECK = new Set(["CC", "CXX", "CPP", "LD", "AR", "AS", "FC", "NM", "RANLIB", "STRIP", "OBJCOPY", "CROSS_COMPILE", "PKG_CONFIG", "CMAKE_TOOLCHAIN_FILE"]);
const FLAGS_ENV_RE = /^(?:C|CXX|CPP|LD|F|CGO_(?:C|CXX|CPP|F|LD)|RUST|RUSTDOC|CARGO_BUILD_RUST)FLAGS$/;

/** Verdict for setting environment variable `name` to `value` (null when harmless). */
function envNameVerdict(name, value, st, ctx) {
  const up = name.toUpperCase();
  if (ENV_DENY.has(up)) return deny(`${name}= library injection`);
  if (ENV_GREY.has(up)) return grey(`sets ${name}`);
  if (TOOL_ENV_PATHCHECK.has(up) || FLAGS_ENV_RE.test(up)) {
    const v = String(value ?? "");
    if (TOOL_ENV_PATHCHECK.has(up) && /\s/.test(v.trim())) return grey(`sets ${name} to a command line`);
    if (/(?:^|\s)-(?:fplugin|B|wrapper|specs|Xclang|Xplugin|load|-plugin|plugin)|(?:^|\s)-C\s*(?:linker|link-arg|link-args|codegen-backend|llvm-args)\b|(?:^|\s)-Z/.test(v)) return grey(`sets ${name} with a plugin, linker or unstable option`);
    const hit = st && ctx ? outsideRef(v, st, ctx) : (/[\\/~$%]/.test(v) ? v : null);
    return hit !== null ? grey(`sets ${name} to a path outside the workspace (${hit})`) : null;
  }
  if (TOOLCHAIN_ENV_GREY_RE.test(up) && !TOOLCHAIN_ENV_OK.has(up)) return grey(`sets ${name}`);
  return null;
}
const SECRETISH_NAME_RE = /TOKEN|SECRET|PASSW|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|AUTH|SESSION|COOKIE/i;

const SYSTEM_DIRS_POSIX = [
  "/", "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/libx32", "/opt", "/proc", "/root", "/sbin", "/srv",
  "/sys", "/usr", "/var", "/home", "/Users", "/System", "/Library", "/Applications", "/private", "/private/etc", "/private/var", "/Volumes", "/mnt", "/media",
];
const SYSTEM_DIRS_WIN = ["\\windows", "\\program files", "\\program files (x86)", "\\programdata", "\\users", "\\windows\\system32"];

const SAFE_SCRIPT_RE =
  /^(?:test|tests|spec|unit|integration|lint|lint:fix|typecheck|type-check|types|tsc|check|checks|verify|build|compile|bundle|fmt|format|prettier|eslint|stylelint|dev|start|serve|preview|watch|coverage|cov|bench|benchmark|e2e|storybook|docs|doc|clean|generate|gen|codegen|validate|ci|prepare|pretest|posttest|test-\S+|test:\S+|build:\S+|lint:\S+|check:\S+|dev:\S+|fmt:\S+|format:\S+|typecheck:\S+|e2e:\S+)$/i;
const UNSAFE_SCRIPT_RE = /deploy|publish|release|push|upload|prod|migrate|seed|drop|reset|destroy|nuke|wipe|login|auth|secret/i;

// Dev tools that may be launched through npx/bunx/pnpm dlx/yarn dlx or node_modules/.bin.
const JS_DEV_TOOLS = new Set([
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

const PY_MODULE_TOOLS = new Set([
  "pytest", "unittest", "mypy", "ruff", "black", "isort", "flake8", "pylint", "pyright", "coverage", "tox", "nox", "doctest",
  "compileall", "py_compile", "pydoc", "build", "pip", "venv", "pyflakes", "bandit", "pycodestyle", "pydocstyle", "json.tool",
  "site", "sphinx", "mkdocs", "hatch", "pdm", "poetry", "uv", "pre_commit", "pre-commit", "ty", "basedpyright",
]);
const PY_TOOLS = new Set([
  "pytest", "py.test", "mypy", "ruff", "black", "isort", "flake8", "pylint", "pyright", "basedpyright", "coverage", "tox",
  "nox", "bandit", "pycodestyle", "pydocstyle", "pyflakes", "sphinx-build", "mkdocs", "ty", "yapf", "autopep8", "vulture",
]);

const SAFE_MAKE_TARGETS_RE = /^(?:all|build|test|tests|check|lint|fmt|format|typecheck|compile|clean|default|help|install-deps|deps|vet|docs|bench|coverage|ci|verify|dev)$/i;

// Commands whose positional arguments are read paths. Value = number of leading positionals that are NOT paths.
const READ_COMMANDS = new Map([
  ["cat", 0], ["bat", 0], ["batcat", 0], ["less", 0], ["more", 0], ["head", 0], ["tail", 0], ["nl", 0], ["wc", 0],
  ["xxd", 0], ["od", 0], ["hexdump", 0], ["strings", 0], ["md5sum", 0], ["sha1sum", 0], ["sha224sum", 0],
  ["sha256sum", 0], ["sha384sum", 0], ["sha512sum", 0], ["shasum", 0], ["md5", 0], ["cksum", 0], ["b2sum", 0], ["sum", 0],
  ["diff", 0], ["cmp", 0], ["comm", 0], ["colordiff", 0], ["delta", 0], ["difft", 0], ["column", 0], ["fold", 0], ["fmt", 0],
  ["rev", 0], ["tac", 0], ["expand", 0], ["unexpand", 0], ["iconv", 0], ["base64", 0], ["paste", 0], ["join", 0], ["uniq", 0],
  ["cut", 0], ["tr", 0], ["look", 0], ["pr", 0], ["zcat", 0], ["zless", 0], ["bzcat", 0], ["xzcat", 0], ["zstdcat", 0],
  ["jq", 1], ["yq", 1], ["gojq", 1], ["jaq", 1], ["dasel", 0], ["xmllint", 0], ["csvlook", 0], ["mlr", 0], ["glow", 0],
  ["sort", 0], ["type", 0], ["get-content", 0], ["gc", 0], ["get-filehash", 0], ["format-hex", 0], ["fc", 0], ["comp", 0],
  ["ffprobe", 0], ["mediainfo", 0], ["exiftool", 0], ["identify", 0], ["pdfinfo", 0], ["pdftotext", 0], ["otool", 0],
  ["nm", 0], ["objdump", 0], ["readelf", 0], ["ldd", 0], ["size", 0], ["lipo", 0], ["codesign", 0], ["plutil", 0],
]);
// Commands that only inspect metadata (names, sizes, existence) of their path arguments.
const META_COMMANDS = new Set([
  "ls", "ll", "la", "lsd", "eza", "exa", "dir", "vdir", "tree", "file", "stat", "du", "df", "realpath", "readlink",
  "basename", "dirname", "pathchk", "test-path", "resolve-path", "split-path", "join-path", "get-item", "gi",
  "get-childitem", "gci", "get-itemproperty", "gp", "get-itempropertyvalue", "gpv", "get-acl", "mdls", "getfattr",
  "lsattr", "namei", "dust", "ncdu", "erd", "broot", "mdfind",
]);
// Pure, side-effect-free commands with no meaningful path arguments.
const PURE_COMMANDS = new Set([
  "echo", "printf", "true", "false", ":", "pwd", "whoami", "id", "groups", "hostname", "uname", "uptime", "date", "cal",
  "nproc", "arch", "locale", "tty", "sleep", "seq", "expr", "test", "[", "[[", "exit", "clear", "cls", "reset", "tput",
  "which", "whereis", "where.exe", "where", "type", "hash", "command", "free", "vmstat", "iostat", "lscpu", "lsblk", "lsusb", "lspci",
  "sw_vers", "system_profiler", "sysctl", "ioreg", "vm_stat", "ps", "pgrep", "pidof", "lsof", "ss", "netstat", "ifconfig",
  "ip", "route", "arp", "ping", "ping6", "nslookup", "dig", "host", "traceroute", "tracepath", "mtr", "whois",
  "write-host", "write-output", "write-verbose", "write-debug", "write-information", "write-warning", "out-host", "out-null",
  "out-string", "get-date", "get-location", "gl", "get-host", "get-process", "gps", "get-service", "gsv", "get-command",
  "gcm", "get-help", "help", "get-module", "gmo", "get-psdrive", "gdr", "get-culture", "get-uiculture", "get-computerinfo",
  "get-ciminstance", "gcim", "get-wmiobject", "gwmi", "get-netipaddress", "get-netadapter", "get-nettcpconnection",
  "get-member", "gm", "get-alias", "gal", "get-timezone", "get-uptime", "get-random", "start-sleep", "measure-object",
  "measure", "select-object", "select", "sort-object", "group-object", "group", "format-table", "ft", "format-list", "fl",
  "format-wide", "fw", "format-custom", "convertto-json", "convertfrom-json", "convertto-csv", "convertfrom-csv",
  "convertto-xml", "convertto-html", "convertfrom-stringdata", "convertfrom-markdown", "get-unique", "compare-object",
  "tee-object", "where-object", "foreach-object", "new-timespan", "get-psreadlineoption", "get-executionpolicy",
  "get-psprovider", "get-pssessionconfiguration", "test-json", "get-verb", "get-error", "get-hotfix", "get-wineventlog",
  "get-winevent", "get-eventlog", "ver", "vol", "systeminfo", "tasklist", "chcp", "title", "rem", "color",
  "top", "htop", "btop", "w", "who", "last", "dmesg", "journalctl", "lsmod", "getconf", "nvidia-smi", "sensors",
  "launchctl", "defaults", "scutil", "networksetup", "diskutil", "systemctl", "service", "sc", "sc.exe", "reg", "reg.exe",
  "getent", "finger", "jobs", "fg", "wait", "times", "umask", "ulimit", "nice", "renice", "printenv", "env", "set",
  "get-childitem-env", "history", "alias", "unalias", "unset", "export", "declare", "typeset", "local", "readonly", "shopt",
  "setopt", "bindkey", "set-strictmode", "set-psdebug",
]);

// Subcommand tables for system tools that are only safe in read-only form.
const READONLY_SUBCOMMANDS = {
  launchctl: /^(?:list|print|print-disabled|blame|version|help|managerpid|manageruid|managername|error|dumpstate)$/i,
  defaults: /^(?:read|read-type|domains|find|help)$/i,
  scutil: /^(?:--get|--dns|--proxy|--nwi|-r)$/i,
  networksetup: /^-(?:list|get|print|show)/i,
  diskutil: /^(?:list|info|activity|apfs)$/i,
  systemctl: /^(?:status|is-active|is-enabled|is-failed|is-system-running|list-units|list-unit-files|list-timers|list-sockets|list-dependencies|show|cat|help|--version|get-default)$/i,
  service: null, // special-cased (service <name> status)
  sc: /^(?:query|queryex|qc|qdescription|qfailure|qtriggerinfo|getdisplayname|getkeyname|enumdepend|sdshow)$/i,
  "sc.exe": /^(?:query|queryex|qc|qdescription|qfailure|qtriggerinfo|getdisplayname|getkeyname|enumdepend|sdshow)$/i,
  reg: /^query$/i,
  "reg.exe": /^query$/i,
  ip: /^(?:a|addr|address|r|route|l|link|n|neigh|neighbor|-\w+|rule|maddr|monitor|netns)$/i,
  sysctl: null,
};

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function lowerHead(text) {
  let h = String(text);
  const slash = Math.max(h.lastIndexOf("/"), h.lastIndexOf("\\"));
  const base = slash >= 0 ? h.slice(slash + 1) : h;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/i, "");
}

function hasPathSep(text) {
  return /[\\/]/.test(text);
}

function wordIsDynamic(w) {
  return w.hasSub || w.expansions.length > 0;
}

const RESOLVABLE_VARS = new Set(["home", "env:userprofile", "env:home", "userprofile", "homepath", "env:temp", "env:tmp", "temp", "tmp", "tmpdir", "env:appdata", "appdata", "env:localappdata", "localappdata"]);

function homeOnlyExpansion(w, ctx) {
  // `$HOME/x`, `${HOME}/x`, `$env:USERPROFILE\x`, `%USERPROFILE%\x` are resolvable; anything else is dynamic.
  if (w.hasSub) return false;
  if (w.expansions.length === 0) return true;
  if (w.expansions.length > 1) return false;
  if (!RESOLVABLE_VARS.has(w.expansions[0].toLowerCase())) return false;
  if (!/^(?:\$\{?[A-Za-z_:]+\}?|%[A-Za-z_]+%)/.test(w.raw)) return false;
  // Only resolvable when the path layer really expands this spelling (e.g. `${env:USERPROFILE}`); otherwise the
  // literal text would be treated as a harmless relative path.
  if (!ctx) return true;
  const expanded = expandHomeAndEnv(w.text, ctx);
  return expanded !== w.text && !/^(?:\$|%[A-Za-z_]+%)/.test(expanded);
}

const CRED_HINT_RE = /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.docker|\.netrc|_netrc|\.git-credentials|gcloud|keychains?|id_(?:rsa|dsa|ecdsa|ed25519))(?:[\\/]|$)|oauth|credential|token/i;

const SENSITIVE_SAMPLES = [".env", ".env.local", ".env.production", "credentials.json", "secrets.json", "secret.yaml", "server.pem", "server.key", "cert.p12", "id_rsa", "id_ed25519"];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Regex source for one path segment of a glob (no separators). `dotSafe`: a leading wildcard never matches a dot. */
function globSegSource(seg, dotSafe) {
  if (seg === "**") return null;
  let re = dotSafe && /^[*?[]/.test(seg) ? "(?!\\.)" : "";
  for (let i = 0; i < seg.length; i += 1) {
    const c = seg[i];
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const j = seg.indexOf("]", i + 2);
      if (j < 0) { re += "\\["; continue; }
      let body = seg.slice(i + 1, j);
      const neg = /^[!^]/.test(body);
      if (neg) body = body.slice(1);
      re += "[" + (neg ? "^/" : "") + body.replace(/[\\\]^]/g, "\\$&") + "]";
      i = j;
    } else re += escapeRe(c);
  }
  return re;
}

function globToRegex(glob, caseInsensitive, dotSafe = false) {
  const src = globSegSource(glob, dotSafe);
  try { return new RegExp(`^${src === null ? ".*" : src}$`, caseInsensitive ? "i" : ""); } catch { return null; }
}

/** Regex for a whole glob path: `absDir` (no wildcards) followed by wildcard segments (`**` spans directories). */
function globPathRegex(absDir, restSegs, ctx, dotSafe) {
  let src = escapeRe(toSlashPath(absDir).replace(/\/+$/, ""));
  for (const seg of restSegs) {
    if (seg === "") continue;
    const part = globSegSource(seg, dotSafe);
    src += part === null ? "(?:/[^/]+)*" : `/${part}`;
  }
  try { return new RegExp(`^${src}$`, ctx.caseInsensitive ? "i" : ""); } catch { return null; }
}

function toSlashPath(p) {
  return String(p).split("\\").join("/");
}

/** Bash brace expansion (`a/{b,c}/d` -> a/b/d, a/c/d); null when the expansion would be too large. */
function expandBraces(text, limit = 64) {
  let out = [text];
  for (let guard = 0; guard < 16; guard += 1) {
    let changed = false;
    const next = [];
    for (const s of out) {
      let open = -1;
      let depth = 0;
      let close = -1;
      const commas = [];
      for (let i = 0; i < s.length; i += 1) {
        if (s[i] === "{") { if (depth === 0) { open = i; commas.length = 0; } depth += 1; }
        else if (s[i] === "}" && depth > 0) { depth -= 1; if (depth === 0) { if (commas.length > 0) { close = i; break; } open = -1; } }
        else if (s[i] === "," && depth === 1) commas.push(i);
      }
      if (close < 0) { next.push(s); continue; }
      changed = true;
      const cuts = [open, ...commas, close];
      for (let k = 0; k + 1 < cuts.length; k += 1) next.push(s.slice(0, open) + s.slice(cuts[k] + 1, cuts[k + 1]) + s.slice(close + 1));
      if (next.length > limit) return null;
    }
    out = next;
    if (!changed) return out;
  }
  return null;
}

// Credential material under $HOME (POSIX separators). `roots` are stores whose listing is already sensitive; `files`
// are individual secrets; `containers` are generic parents a recursive reader would walk into.
const GLOB_CRED_ROOTS = [".ssh", ".aws", ".gnupg", ".azure", ".kube", ".config/gcloud", "AppData/Roaming/gcloud", "Library/Keychains"];
const GLOB_CRED_FILES = [
  ".ssh/id_rsa", ".ssh/id_ed25519", ".ssh/id_ecdsa", ".ssh/id_dsa", ".aws/credentials", ".aws/config", ".kube/config",
  ".config/gcloud/credentials.db", ".config/gh/hosts.yml", ".docker/config.json", ".netrc", "_netrc", ".git-credentials",
  ".pypirc", ".pgpass", ".my.cnf", ".gemini/antigravity-cli/antigravity-oauth-token", ".gemini/oauth_creds.json",
  ".claude/.credentials.json", ".codex/auth.json", "Library/Keychains/login.keychain-db",
];
const GLOB_CRED_CONTAINERS = [".config", ".config/gh", ".docker", ".gemini", ".gemini/antigravity-cli", ".claude", ".codex"];

function globCredentialHit(re, ctx) {
  const homes = [...new Set([ctx.home, realpathMaybe(ctx, ctx.home)].filter(Boolean).map((h) => toSlashPath(h).replace(/\/+$/, "")))];
  const hit = (list) => homes.some((h) => list.some((rel) => re.test(`${h}/${rel}`)));
  if (hit(GLOB_CRED_ROOTS)) return "root";
  if (hit(GLOB_CRED_FILES)) return "file";
  if (hit(GLOB_CRED_CONTAINERS)) return "container";
  return null;
}

/**
 * Classify one path-like word for a given access. Handles globs, dynamic values and unknown base directories.
 */
function checkPathWord(word, access, st, ctx) {
  const text = word.text;
  if (!text || text === "-" || text === "--") return approve("stdin/stdout");
  const lower = text.toLowerCase();
  if (["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "nul", "$null", "con", "/dev/zero", "/dev/random", "/dev/urandom"].includes(lower)) {
    return access === "write" || access === "delete" ? (lower === "/dev/zero" || lower === "/dev/random" || lower === "/dev/urandom" ? grey(`write to ${text}`) : approve("null device")) : approve("device read");
  }
  if (/^\/dev\//.test(lower) && access !== "read" && access !== "meta") return grey(`device path ${text}`);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !/^file:\/\//i.test(text)) return approve("url literal");
  const dynamic = wordIsDynamic(word) && !homeOnlyExpansion(word, ctx);
  if (dynamic || (st.baseUnknown && !isAbsoluteLike(text, ctx))) {
    if (CRED_HINT_RE.test(text) && (access === "read")) return deny(`dynamic path pointing at credential material (${text})`);
    if (access === "meta") return approve("dynamic metadata path");
    return grey(`dynamic or unresolved path (${word.raw || text})`);
  }
  const expanded = expandHomeAndEnv(text, ctx);
  if (word.glob && opts_dialect(st) === "posix" && /\{[^}]*,/.test(text)) {
    // Brace expansion happens before globbing: check every alternative on its own.
    const alts = expandBraces(text);
    if (!alts) return grey(`brace expansion too large to analyze (${text})`);
    if (alts.length > 1) {
      let r = null;
      for (const alt of alts) {
        const pr = checkPathWord({ ...word, text: alt, raw: alt, glob: /[*?[]/.test(alt) }, access, st, ctx);
        if (pr.verdict === "deny") return pr;
        r = worst(r, pr);
      }
      return r;
    }
  }
  if (word.glob && /[*?[{]/.test(expanded)) {
    const P = ctx.P;
    const norm = ctx.platform === "win32" ? expanded.replace(/\//g, "\\") : expanded;
    const segs = norm.split(/[\\/]/);
    const firstGlob = segs.findIndex((s) => /[*?[{]/.test(s));
    const dirPart = segs.slice(0, firstGlob).join(ctx.platform === "win32" ? "\\" : "/") || (norm.startsWith("/") || norm.startsWith("\\") ? (ctx.platform === "win32" ? "\\" : "/") : ".");
    const dirRes = classifyPathAccess(dirPart, access === "meta" ? "meta" : access, ctx, st.base);
    if (dirRes.verdict === "deny") return deny(dirRes.reason);
    const absDir = resolvePath(dirPart, ctx, st.base);
    if (isHostCredential(ctx, absDir)) return access === "meta" ? grey("glob over credential store") : deny("glob over credential store");
    const restSegs = segs.slice(firstGlob);
    // POSIX shells never let a leading `*`/`?`/`[` match a dot; PowerShell/cmd wildcards do.
    const dotSafe = opts_dialect(st) === "posix";
    for (const seg of restSegs) {
      const re = globToRegex(seg, ctx.caseInsensitive, dotSafe);
      if (!re) return grey(`unparseable glob (${text})`);
    }
    // Match the whole pattern (wildcards in any segment, parent levels included) against known credential paths.
    const pathRe = globPathRegex(absDir, restSegs, ctx, dotSafe);
    if (!pathRe) return grey(`unparseable glob (${text})`);
    const hit = globCredentialHit(pathRe, ctx);
    if (hit === "root" || (hit === "file" && access !== "meta")) {
      return access === "meta" ? grey(`glob may cover credential store (${text})`) : deny(`glob may cover credential store (${text})`);
    }
    if (hit && access !== "meta") return grey(`glob may cover a directory holding credentials (${text})`);
    const lastRe = globToRegex(restSegs[restSegs.length - 1], ctx.caseInsensitive);
    const mayHitSecret = lastRe && SENSITIVE_SAMPLES.some((s) => lastRe.test(s));
    if (access === "read" && mayHitSecret) return grey(`glob may match secret files (${text})`);
    if (access === "meta" || access === "read") return approve("glob read");
    if (access === "delete") return grey(`glob delete (${text})`);
    // write via glob (e.g. sed -i src/*.ts): require directory in workspace/temp and not protected
    const probe = classifyPathAccess(P.join(absDir, "__glob_probe__"), "write", ctx, st.base);
    return probe.verdict === "approve" && !mayHitSecret ? approve("glob write in workspace") : grey(`glob write (${text})`);
  }
  const res = classifyPathAccess(expanded, access, ctx, st.base);
  if (res.verdict === "deny") return deny(res.reason);
  if (res.verdict === "grey") return grey(res.reason);
  return approve(res.reason);
}

function opts_dialect(st) {
  return st.dialect || "posix";
}

function isAncestorOrSame(ctx, dir, target) {
  const a = ctx.caseInsensitive ? dir.toLowerCase() : dir;
  const b = ctx.caseInsensitive ? target.toLowerCase() : target;
  const rel = ctx.P.relative(a, b);
  return rel === "" || (!rel.startsWith("..") && !ctx.P.isAbsolute(rel));
}

function isInsideHomeTree(ctx, abs) {
  const rel = ctx.P.relative(ctx.caseInsensitive ? ctx.home.toLowerCase() : ctx.home, ctx.caseInsensitive ? abs.toLowerCase() : abs);
  return rel === "" || (!rel.startsWith("..") && !ctx.P.isAbsolute(rel));
}

function isAbsoluteLike(text, ctx) {
  return /^(?:[a-z]:[\\/]|[\\/]|~|\$home|\$env:userprofile|%userprofile%)/i.test(text);
}

function isFlag(text, dialect) {
  if (text === "-" || text === "--") return false;
  if (text.startsWith("-")) return true;
  if (dialect === "cmd" && /^\/[a-z?]/i.test(text) && text.length <= 6) return true;
  return false;
}

// PowerShell switch parameters that commonly appear next to path parameters; used to tell whether an abbreviated
// parameter name (`-pa`, `-r`, `-f`) is unambiguously a value-taking one.
const PS_COMMON_SWITCHES = [
  "-recurse", "-force", "-raw", "-wait", "-confirm", "-whatif", "-nonewline", "-passthru", "-append", "-noclobber",
  "-asbytestream", "-verbose", "-debug", "-container", "-file", "-directory", "-hidden", "-readonly", "-system",
  "-followsymlink", "-simplematch", "-casesensitive", "-list", "-notmatch", "-allmatches", "-quiet", "-descending",
  "-unique",
];

/**
 * Resolve a (possibly abbreviated) PowerShell parameter name against the value-taking names a handler knows.
 * Returns {name, takesValue}: name is canonical when the abbreviation is unique, takesValue only when every
 * candidate takes a value (an ambiguous switch/value abbreviation never swallows the following word).
 */
function resolvePwshParam(name, valueFlags) {
  if (valueFlags.has(name)) return { name, takesValue: true };
  const known = new Set([...valueFlags, ...PS_COMMON_SWITCHES]);
  if (known.has(name)) return { name, takesValue: false };
  if (name.length < 2 || name.startsWith("--")) return { name, takesValue: false };
  const cands = [...known].filter((k) => k.startsWith(name));
  if (cands.length === 0) return { name, takesValue: false };
  const takesValue = cands.every((c) => valueFlags.has(c));
  return { name: cands.length === 1 ? cands[0] : name, takesValue, candidates: cands };
}

/**
 * Split argv into flags and positionals, honouring `--` and flags that take a value. Quoted flags are still flags:
 * the shell strips the quotes before the program parses its argv (PowerShell cmdlets bind a quoted "-Path" as a
 * plain string, which only makes this stricter).
 */
function splitArgs(words, { valueFlags = new Set(), dialect = "posix", attachedValue = true } = {}) {
  const flags = [];
  const positionals = [];
  let endOfFlags = false;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    const t = w.text;
    if (!endOfFlags && t === "--") { endOfFlags = true; continue; }
    if (!endOfFlags && isFlag(t, dialect)) {
      if (dialect === "pwsh" && t.startsWith("-") && !t.startsWith("--")) {
        // -Name, -Name:Value, -Na (unique prefix)
        const colon = t.indexOf(":");
        const raw = (colon > 0 ? t.slice(0, colon) : t).toLowerCase();
        const res = resolvePwshParam(raw, valueFlags);
        let value = null;
        if (colon > 0) {
          const v = t.slice(colon + 1);
          if (v) value = { ...w, text: v, raw: v };
          else if (res.takesValue && i + 1 < words.length) { value = words[i + 1]; i += 1; }
        } else if (res.takesValue && i + 1 < words.length) { value = words[i + 1]; i += 1; }
        flags.push({ name: res.name, value, word: w, candidates: res.candidates });
        continue;
      }
      const eq = t.indexOf("=");
      const name = (eq > 0 ? t.slice(0, eq) : t).toLowerCase();
      let value = null;
      if (eq > 0 && attachedValue) value = { ...w, text: t.slice(eq + 1), raw: t.slice(eq + 1) };
      else if (valueFlags.has(name) && i + 1 < words.length) { value = words[i + 1]; i += 1; }
      flags.push({ name, value, word: w });
      continue;
    }
    positionals.push(w);
  }
  return { flags, positionals };
}

function hasFlag(flags, ...names) {
  const set = new Set(names.map((n) => n.toLowerCase()));
  return flags.some((f) => set.has(f.name));
}

/** Combined short flags like `-rf` → set of letters. */
function shortLetters(flags) {
  const letters = new Set();
  for (const f of flags) {
    if (/^-[a-z]+$/i.test(f.name) && !f.name.startsWith("--")) for (const c of f.name.slice(1)) letters.add(c);
  }
  return letters;
}

// ---------------------------------------------------------------------------------------------
// Catastrophic delete targets (L0)
// ---------------------------------------------------------------------------------------------

function isCatastrophicTarget(word, st, ctx) {
  const t = word.text;
  if (/--no-preserve-root/.test(t)) return true;
  if (wordIsDynamic(word) && !homeOnlyExpansion(word, ctx)) return false;
  const expanded = expandHomeAndEnv(t, ctx);
  // Strip trailing glob such as `/*`, `~/*`, `C:\*`
  const base = expanded.replace(/\*(?:\.\*)?$/, "") || (expanded.startsWith("/") ? "/" : expanded);
  const target = base === "" ? "/" : base;
  const P = ctx.P;
  const cmp = (p) => (ctx.caseInsensitive ? p.toLowerCase() : p);
  // Check both the symlink-resolved and the literal path: either one naming root/home/a system dir is catastrophic
  // (e.g. macOS /etc -> /private/etc, or a $HOME that is itself reached through a symlink).
  const absList = [...new Set([resolvePath(target, ctx, st.base), P.resolve(st.base, target)])];
  const homes = [...new Set([ctx.home, realpathMaybe(ctx, ctx.home)].filter(Boolean).map(cmp))];
  for (const abs of absList) {
    const absC = cmp(abs);
    if (ctx.platform === "win32") {
      if (/^[a-z]:\\?$/i.test(abs)) return true;
      const noDrive = absC.replace(/^[a-z]:/, "");
      if (SYSTEM_DIRS_WIN.includes(noDrive.replace(/\\$/, ""))) return true;
    } else {
      if (abs === "/") return true;
      if (SYSTEM_DIRS_POSIX.map(cmp).includes(absC.replace(/\/$/, ""))) return true;
    }
    // Home directory itself or any ancestor of home.
    for (const homeC of homes) {
      const rel = P.relative(absC, homeC);
      if (rel === "" || (!rel.startsWith("..") && !P.isAbsolute(rel))) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Statement classification
// ---------------------------------------------------------------------------------------------

/**
 * @param {object} opts
 * @param {object} opts.ctx                PathCtx
 * @param {"posix"|"pwsh"|"cmd"} opts.dialect
 * @param {{allow:string[][], exclude:string[][]}} [opts.rules]
 * @param {number} [opts.depth]
 */
export function classifyCommand(command, opts) {
  const ctx = opts.ctx;
  const dialect = opts.dialect || (ctx.platform === "win32" ? "pwsh" : "posix");
  const depth = opts.depth || 0;
  if (depth > 5) return grey("command nesting too deep");
  if (typeof command !== "string" || !command.trim()) return grey("empty command");

  const parsed = parseShell(command, dialect);
  if (!parsed.ok) {
    const raw = rawCatastrophicScan(command);
    if (raw) return raw;
    return grey(`unanalyzable shell syntax: ${parsed.reason}`);
  }
  const st = { base: opts.base || ctx.cwd, baseUnknown: Boolean(opts.baseUnknown), dialect };
  let result = approve("all segments on L1 whitelist");
  const statements = parsed.statements;
  for (let idx = 0; idx < statements.length; idx += 1) {
    const s = statements[idx];
    // Pipeline-level L0: network fetch piped into an interpreter.
    if (s.pipeIndex > 0) {
      const head = effectiveHead(s, dialect);
      if (head && INTERPRETERS.has(head.name) && !head.hasScriptArg) {
        const upstream = statements.filter((o) => o.pipeline === s.pipeline && o.pipeIndex < s.pipeIndex);
        if (upstream.some((o) => { const h = effectiveHead(o, dialect); return h && NET_FETCH.has(h.name); })) {
          return deny("download piped into an interpreter (remote code execution)");
        }
      }
    }
    const upstream = statements.filter((o) => o.pipeline === s.pipeline && o.pipeIndex < s.pipeIndex);
    const r = classifyStatement(s, st, { ...opts, dialect, depth, upstream });
    result = worst(result, r);
    if (result.verdict === "deny") return result;
  }
  return result;
}

/** Narrow raw-string L0 net for commands the parser refuses (heredocs, case blocks, block comments). */
function rawCatastrophicScan(command) {
  const pats = [
    [/\brm\s+(?:-[a-z]*\s+)*-[a-z]*[rR][a-z]*\s+(?:-[a-z]*\s+)*["']?(?:\/|~|\$HOME|\$\{HOME\})["']?(?:\s|$|\*)/, "recursive delete of root/home"],
    [/--no-preserve-root/, "rm --no-preserve-root"],
    [/\b(?:mkfs(?:\.\w+)?|diskpart|wipefs)\b/, "disk formatting"],
    [/\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|iex|invoke-expression|pwsh|powershell|python3?)\b/i, "download piped into an interpreter"],
    [/(?:^|\s)[-/](?:encodedcommand|enc|ec)(?:\s|:)/i, "PowerShell -EncodedCommand"],
  ];
  for (const [re, why] of pats) if (re.test(command)) return deny(`${why} (L0)`);
  return null;
}

function effectiveHead(s, dialect) {
  const words = stripPrefixes(s.words, dialect).words;
  if (words.length === 0) return null;
  const name = lowerHead(words[0].text);
  const rest = words.slice(1);
  const hasScriptArg = rest.some((w) => !isFlag(w.text, dialect) && w.text !== "-") || rest.some((w) => /^-(?:c|command|file|f|e)$/i.test(w.text));
  return { name, hasScriptArg };
}

/** Remove leading env assignments and transparent wrappers; report what was removed. */
function stripPrefixes(words, dialect) {
  const assigns = [];
  let i = 0;
  let wrappers = [];
  let changed = true;
  let invoked = false; // PowerShell `&` / `.` invocation operator: what follows is always a command, never an expression
  let envSplit = false; // env -S re-splits a string into a new command line
  let chdir = null; // env -C <dir>: the command runs in another directory
  while (changed && i < words.length) {
    changed = false;
    const w = words[i];
    const t = w.text;
    if (dialect !== "pwsh" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) && !w.quoted) {
      const eq = t.indexOf("=");
      assigns.push({ name: t.slice(0, eq), value: t.slice(eq + 1), word: w });
      i += 1;
      changed = true;
      continue;
    }
    const h = lowerHead(t);
    if (h === "env" && i + 1 < words.length) {
      // env [-i] [-u NAME] [NAME=VAL]... cmd
      let j = i + 1;
      while (j < words.length) {
        const tj = words[j].text;
        if (tj === "-i" || tj === "--ignore-environment" || tj === "-0" || tj === "--null" || tj === "-") { j += 1; continue; }
        if (tj === "-u" || tj === "--unset") { j += 2; continue; }
        if (/^-u./.test(tj) || tj.startsWith("--unset=")) { j += 1; continue; }
        if (tj === "-S" || tj === "--split-string" || /^-S./.test(tj) || tj.startsWith("--split-string=") || /^-[i0]+S/.test(tj)) { envSplit = true; j = words.length; break; }
        if (tj === "-C" || tj === "--chdir") { chdir = words[j + 1] || null; j += 2; continue; }
        if (/^-C./.test(tj) || tj.startsWith("--chdir=")) { const v = tj.startsWith("--") ? tj.slice(8) : tj.slice(2); chdir = { ...words[j], text: v, raw: v }; j += 1; continue; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tj)) { const eq = tj.indexOf("="); assigns.push({ name: tj.slice(0, eq), value: tj.slice(eq + 1), word: words[j] }); j += 1; continue; }
        break;
      }
      if (envSplit) { wrappers.push("env"); i = words.length; break; }
      if (j < words.length) { wrappers.push("env"); i = j; changed = true; continue; }
      break;
    }
    if (h === "cross-env" || h === "cross-env-shell") {
      let j = i + 1;
      while (j < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[j].text)) {
        const tj = words[j].text; const eq = tj.indexOf("=");
        assigns.push({ name: tj.slice(0, eq), value: tj.slice(eq + 1), word: words[j] });
        j += 1;
      }
      wrappers.push(h);
      i = j;
      changed = true;
      continue;
    }
    if (h === "timeout" || h === "gtimeout") {
      let j = i + 1;
      while (j < words.length && words[j].text.startsWith("-")) {
        if (/^-(?:s|k|-signal|-kill-after)$/.test(words[j].text)) j += 2; else j += 1;
      }
      if (j < words.length && /^\d+(?:\.\d+)?[smhd]?$/.test(words[j].text)) j += 1;
      wrappers.push(h);
      i = j;
      changed = true;
      continue;
    }
    if (h === "nohup" || h === "time" || h === "command" && words[i + 1] && !/^-[vV]$/.test(words[i + 1].text) || h === "builtin" || h === "exec" || h === "stdbuf" || h === "unbuffer" || h === "caffeinate" || h === "chronic" || h === "ionice" || (h === "nice" && words.length > i + 1)) {
      let j = i + 1;
      while (j < words.length && words[j].text.startsWith("-")) {
        if (/^-(?:n|c|-adjustment|o|e|i|class|classdata)$/.test(words[j].text)) j += 2; else j += 1;
      }
      if (h === "nice" && j < words.length && /^-?\d+$/.test(words[j].text)) j += 1;
      wrappers.push(h);
      i = j;
      changed = true;
      continue;
    }
    if (dialect === "pwsh" && !invoked && (t === "&" || (t === "." && !w.quoted && i + 1 < words.length))) { invoked = true; i += 1; changed = true; continue; }
  }
  return { words: words.slice(i), assigns, wrappers, invoked, envSplit, chdir };
}

function checkAssignments(assigns, st, ctx) {
  let r = null;
  for (const a of assigns) {
    const ev = envNameVerdict(a.name, a.value, st, ctx);
    if (ev && ev.verdict === "deny") return ev;
    r = worst(r, ev);
    if (a.word.hasSub) r = worst(r, grey(`assignment from command substitution`));
  }
  return r;
}

function classifySubs(words, opts, st) {
  let r = null;
  for (const w of words) {
    if (!w || !w.subs) continue;
    for (const sub of w.subs) {
      const inner = classifyCommand(sub.src, { ...opts, dialect: sub.dialect, depth: (opts.depth || 0) + 1, base: st.base, baseUnknown: st.baseUnknown });
      r = worst(r, inner);
      if (inner.verdict === "deny") return inner;
    }
    if (w.methodCall) r = worst(r, grey("method invocation in expression"));
  }
  return r;
}

function matchesPrefix(argvLower, prefix) {
  if (prefix.length === 0 || prefix.length > argvLower.length) return false;
  for (let i = 0; i < prefix.length; i += 1) if (argvLower[i] !== prefix[i]) return false;
  return true;
}

function classifyStatement(s, st, opts) {
  const ctx = opts.ctx;
  const dialect = opts.dialect;
  let r = null;

  // Command/process substitutions anywhere in the statement (words and redirect targets) are classified recursively.
  const subWords = [...s.words, ...s.redirects.map((x) => x.target).filter(Boolean)];
  const subRes = classifySubs(subWords, opts, st);
  if (subRes && subRes.verdict === "deny") return subRes;
  r = worst(r, subRes);

  // Redirections
  for (const red of s.redirects) {
    if (!red.target) continue; // fd duplication like 2>&1
    if (red.op === "<<<") continue;
    const access = red.op.startsWith("<") && red.op !== "<>" ? "read" : "write";
    const pr = checkPathWord(red.target, access, st, ctx);
    if (pr.verdict === "deny") return pr;
    r = worst(r, pr);
  }

  const { words, assigns, wrappers, invoked, envSplit, chdir } = stripPrefixes(s.words, dialect);
  const ar = checkAssignments(assigns, st, opts.ctx);
  if (ar && ar.verdict === "deny") return ar;
  r = worst(r, ar);
  if (envSplit) return worst(r, grey("env -S splits a string into a new command line"));
  if (chdir) {
    // env -C <dir> cmd: the command's relative paths resolve against <dir>, not the current directory.
    st = { ...st };
    const cr = changeDirectory(chdir, st, ctx);
    if (cr.verdict !== "approve") r = worst(r, cr);
  }

  if (words.length === 0) {
    return r || approve("assignment only");
  }

  // PowerShell expression / assignment statements: `$x = ...`, `$env:X = ...`, `$_.Name`, `"text"`, `1 + 2`.
  // After the `&` / `.` invocation operators the first word is always a command name, even when quoted.
  if (dialect === "pwsh" && !invoked) {
    const first = words[0];
    const isExpr = (first.expansions.length > 0 && first.text.startsWith("$")) || /^\d/.test(first.text) || first.strLit || (first.hasSub && first.text.startsWith(SUB_PLACEHOLDER));
    if (isExpr) {
      r = worst(r, classifyPwshExpression(words, st, opts, s));
      if (r.verdict === "deny") return r;
      // A string literal in command position is never run without `&`, but stay on the safe side for L0 names.
      if (first.strLit && !wordIsDynamic(first)) {
        const l0s = l0Statement(lowerHead(first.text), first, words.slice(1), words, st, opts);
        if (l0s) r = worst(r, l0s);
      }
      return r;
    }
  }

  if (s.background) r = worst(r, grey("background job"));

  const head = words[0];
  if (wordIsDynamic(head)) return worst(r, grey(`dynamic command name (${head.raw})`));
  if (head.scriptblock !== null) return worst(r, grey("script block invocation"));
  const name = lowerHead(head.text);
  const args = words.slice(1);

  // User-configured prefixes (global config only). Exclude wins over allow; L0 checks below still run first.
  const argvLower = words.map((w) => (ctx.caseInsensitive || dialect !== "posix" ? w.text.toLowerCase() : w.text));
  argvLower[0] = name;
  const excluded = (opts.rules?.exclude || []).some((p) => matchesPrefix(argvLower, p));

  // L0 runs on the literal name and, in PowerShell, on the alias target too (`saps`/`start` -> Start-Process).
  const aliasName = dialect === "pwsh" && PS_ALIASES[name] && !/\.(?:exe|com)$/i.test(head.text) ? PS_ALIASES[name] : null;
  for (const n0 of aliasName && aliasName !== name ? [name, aliasName] : [name]) {
    const l0 = l0Statement(n0, head, args, words, st, opts);
    if (l0) {
      if (l0.verdict === "deny") return l0;
      r = worst(r, l0);
    }
  }
  if (excluded) return worst(r, grey(`matches user excludeCommandPrefixes`));
  const allowed = (opts.rules?.allow || []).some((p) => matchesPrefix(argvLower, p));
  if (allowed) {
    // Still refuse to auto-approve user-allowed commands that name host credential paths.
    for (const w of args) {
      if (hasPathSep(w.text) || w.text.startsWith("~") || w.text.startsWith(".")) {
        const pr = checkPathWord(w, "meta", st, ctx);
        if (pr.verdict !== "approve" || isHostCredential(ctx, resolvePath(expandHomeAndEnv(w.text, ctx), ctx, st.base))) {
          return worst(r, grey(`user-allowed command touches sensitive path (${w.text})`));
        }
      }
    }
    return worst(r, approve(`matches user allowCommandPrefixes`));
  }

  const l1 = l1Statement(name, head, args, st, opts, wrappers);
  return worst(r, l1);
}

// ---------------------------------------------------------------------------------------------
// L0
// ---------------------------------------------------------------------------------------------

function quoteForUser(words) {
  return words.map((w) => w.raw || w.text).join(" ");
}

/** powershell.exe / pwsh host parameter name: `/x` and `-x` are equivalent, `-x:value` binds a value. */
function pwshHostParam(t) {
  const m = /^[-/]([a-z?]+)(?::.*)?$/i.exec(t);
  return m ? m[1].toLowerCase() : null;
}

function isPwshEncodedParam(t) {
  const p = pwshHostParam(t);
  if (!p) return false;
  return p === "ec" || p === "ea" || "encodedcommand".startsWith(p) || (p.length >= 2 && "encodedarguments".startsWith(p));
}

/** Start-Process -Verb RunAs in any spelling: `-Verb RunAs`, `-Verb:RunAs`, `-ve runas`, quoted values. */
function startProcessElevates(lowerTexts) {
  for (let i = 0; i < lowerTexts.length; i += 1) {
    const m = /^-(ve|ver|verb)(?::(.*))?$/.exec(lowerTexts[i]);
    if (!m) continue;
    const value = m[2] !== undefined && m[2] !== "" ? m[2] : lowerTexts[i + 1] || "";
    if (/^runas(?:user)?$/.test(value.replace(/^['"]|['"]$/g, ""))) return true;
  }
  return false;
}

function l0Statement(name, head, args, words, st, opts) {
  const ctx = opts.ctx;
  const dialect = opts.dialect;
  const texts = args.map((w) => w.text);
  const lowerTexts = texts.map((t) => t.toLowerCase());

  if (PRIV_ESC.has(name) || (name === "start-process" && startProcessElevates(lowerTexts))) {
    return deny(
      `Privilege escalation is never run by the agent (agy-fixpack L0). Ask the user to run this themselves in their own terminal: ${quoteForUser(words)}`,
    );
  }

  // SSRF metadata endpoints via network-capable commands.
  if (texts.some((t) => SSRF_RE.test(t))) {
    if (NET_CAPABLE.has(name) || name === "python" || name === "python3" || name === "node") return deny("cloud metadata endpoint access (SSRF)");
  }

  // Encoded PowerShell (`-enc`, `/enc`, `-EncodedCommand:<b64>`, any unambiguous prefix)
  if (SHELLS_PWSH.has(name) && lowerTexts.some((t) => isPwshEncodedParam(t))) {
    return deny("PowerShell -EncodedCommand hides the executed code");
  }

  if (name === "iex" || name === "invoke-expression") return deny("Invoke-Expression executes arbitrary strings");
  if (INTERPRETERS.has(name) || SHELLS_POSIX.has(name)) {
    // bash <(curl ...), sh -c "$(curl ...)", python -c "$(wget -O- ...)"
    for (const w of args) for (const sub of w.subs || []) {
      const p = parseShell(sub.src, sub.dialect);
      if (p.ok && p.statements.some((x) => { const h = effectiveHead(x, sub.dialect); return h && NET_FETCH.has(h.name); })) {
        return deny("downloaded code passed to an interpreter");
      }
    }
  }

  // Disk / boot / power
  if (/^mkfs(?:\.\w+)?$/.test(name) || ["diskpart", "wipefs", "fdisk", "sfdisk", "gdisk", "parted", "format-volume", "clear-disk", "initialize-disk", "remove-partition", "bcdedit", "newfs", "newfs_apfs"].includes(name)) {
    return deny(`disk/boot modification (${name})`);
  }
  if (name === "diskutil" && /^(?:erase|zero|secureerase|partition|reformat|apfs)/i.test(texts[0] || "") && !/^(?:apfs)$/i.test(texts[0] || "")) {
    return deny("diskutil erase/partition");
  }
  if (name === "format" && texts.some((t) => /^[a-z]:\\?$/i.test(t))) return deny("format drive");
  if (name === "dd" && texts.some((t) => /^of=\/dev\//.test(t) || /^of=\\\\\.\\/i.test(t))) return deny("dd onto a raw device");
  if (["shutdown", "reboot", "halt", "poweroff", "stop-computer", "restart-computer"].includes(name)) return deny(`power control (${name})`);
  if (name === "init" && /^[06]$/.test(texts[0] || "")) return deny("init runlevel change");
  if (name === "systemctl" && /^(?:poweroff|reboot|halt|kexec|suspend|hibernate)$/i.test(texts[0] || "")) return deny("systemctl power control");
  if (name === "csrutil" && /disable/i.test(texts.join(" "))) return deny("disable System Integrity Protection");
  if (name === "spctl" && /--master-disable|--global-disable/i.test(texts.join(" "))) return deny("disable Gatekeeper");
  if (name === "set-mppreference" && /-Disable\w*\s*(?::\s*)?\$?true|-Disable\w+(?:$|\s)/i.test(texts.join(" "))) return deny("disable Microsoft Defender");
  if (name === "kill" && texts.length > 0 && texts[texts.length - 1] === "-1") return deny("kill -1 signals every process");

  // Catastrophic deletes
  const isRm = ["rm", "unlink", "shred", "srm", "trash", "rmdir"].includes(name);
  const isPsDel = ["remove-item", "ri", "del", "erase", "rd", "rmdir", "rm"].includes(name) && dialect !== "posix";
  const isCmdDel = dialect === "cmd" && ["del", "erase", "rd", "rmdir"].includes(name);
  if (isRm || isPsDel || isCmdDel) {
    const { flags, positionals } = splitArgs(args, { dialect, valueFlags: new Set(["-path", "-literalpath", "-filter", "-include", "-exclude"]) });
    // Every flag value counts as a possible target (`-Path:C:\`, abbreviated `-pa:C:\`); only root/home/system
    // directories are catastrophic, so values of other flags cannot cause false denies in practice.
    const targets = [...positionals, ...flags.filter((f) => f.value).map((f) => f.value)];
    const letters = shortLetters(flags);
    const recursive = letters.has("r") || letters.has("R") || hasFlag(flags, "--recursive", "-recurse", "-rec", "/s") || name === "rd" || name === "rmdir";
    if (texts.some((t) => t === "--no-preserve-root")) return deny("rm --no-preserve-root");
    if (recursive || isCmdDel || isPsDel) {
      for (const tw of targets) if (isCatastrophicTarget(tw, st, ctx)) return deny(`recursive delete of root/home/system directory (${tw.text})`);
    }
  }
  if (name === "find" && texts.includes("-delete")) {
    const firstExpr = texts.findIndex((t) => /^[-(!]/.test(t));
    const roots = args.slice(0, firstExpr < 0 ? args.length : firstExpr);
    if (roots.some((w) => isCatastrophicTarget(w, st, ctx))) return deny("find -delete over root/home");
  }
  if ((name === "chmod" || name === "chown" || name === "chgrp" || name === "icacls" || name === "takeown") && texts.some((t) => /^-R$|^--recursive$|^\/t$|^\/r$/i.test(t))) {
    const pos = args.filter((w) => !isFlag(w.text, dialect));
    if (pos.slice(1).some((w) => isCatastrophicTarget(w, st, ctx)) || (name === "icacls" || name === "takeown") && pos.some((w) => isCatastrophicTarget(w, st, ctx))) {
      return deny(`recursive permission change on root/home/system directory`);
    }
  }

  // Forced pushes
  if (name === "git") {
    const g = parseGit(args);
    if (g.sub === "push") {
      const rest = g.rest.map((w) => w.text);
      const plainForce = rest.some((t) => t === "--force" || t === "--mirror" || (/^-[a-zA-Z]+$/.test(t) && t.includes("f")) || /^\+\S/.test(t));
      if (plainForce) return deny("git force/mirror push rewrites remote history (use --force-with-lease and ask the user)");
    }
  }

  // Destructive SQL through database clients
  if (DB_CLIENTS.has(name)) {
    const joined = texts.join(" ");
    if (/\bDROP\s+(?:DATABASE|SCHEMA)\b|\bTRUNCATE\s+(?:TABLE\s+)?\w|\bFLUSHALL\b|\bFLUSHDB\b|dropDatabase\s*\(/i.test(joined)) {
      return deny("destructive database statement");
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// L1
// ---------------------------------------------------------------------------------------------

function readPaths(words, st, ctx, access = "read") {
  let r = approve("read-only command");
  for (const w of words) {
    const pr = checkPathWord(w, access, st, ctx);
    if (pr.verdict === "deny") return pr;
    r = worst(r, pr);
  }
  return r;
}

function writePaths(words, st, ctx, access = "write") {
  let r = approve("workspace write");
  for (const w of words) {
    const pr = checkPathWord(w, access, st, ctx);
    if (pr.verdict === "deny") return pr;
    r = worst(r, pr);
  }
  return r;
}

function isVersionOrHelp(args, name = "") {
  if (args.length !== 1) return false;
  const t = args[0].text;
  // Shells and some interpreters treat -v / -h as "verbose" / an option and then read commands from stdin.
  if (SHELLS_POSIX.has(name)) return t === "--version" || t === "--help";
  if (SHELLS_PWSH.has(name)) return /^(?:--version|-version|-help|-\?|\/\?)$/i.test(t);
  if (name === "cmd") return t === "/?";
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(name) || name === "py" || name === "ruby" || name === "irb") return /^(?:--version|-V|--help|-h)$/.test(t);
  return /^(?:--version|-version|-v|-V|version|--help|-help|-h|help|\/\?|-\?)$/.test(t);
}

const PS_ALIASES = {
  ls: "get-childitem", dir: "get-childitem", gci: "get-childitem", cat: "get-content", gc: "get-content", type: "get-content",
  sls: "select-string", cd: "set-location", sl: "set-location", chdir: "set-location", pushd: "push-location", popd: "pop-location",
  cp: "copy-item", copy: "copy-item", cpi: "copy-item", mv: "move-item", move: "move-item", mi: "move-item",
  rm: "remove-item", del: "remove-item", erase: "remove-item", rd: "remove-item", rmdir: "remove-item", ri: "remove-item",
  ni: "new-item", md: "mkdir", mkdir: "mkdir", ren: "rename-item", rni: "rename-item", echo: "write-output", write: "write-output",
  "?": "where-object", where: "where-object", "%": "foreach-object", foreach: "foreach-object", select: "select-object",
  sort: "sort-object", tee: "tee-object", iwr: "invoke-webrequest", irm: "invoke-restmethod", curl: "invoke-webrequest",
  wget: "invoke-webrequest", sc: "set-content", ac: "add-content", clc: "clear-content", ii: "invoke-item", start: "start-process",
  saps: "start-process", kill: "stop-process", spps: "stop-process", ps: "get-process", pwd: "get-location", cls: "clear-host",
  clear: "clear-host", gl: "get-location", gi: "get-item", gp: "get-itemproperty", rvpa: "resolve-path", measure: "measure-object",
  group: "group-object", diff: "compare-object", compare: "compare-object", h: "get-history", history: "get-history",
};

/**
 * Find the top-level assignment operator of a PowerShell expression statement (`=`, `+=`, `-=`, `*=`, `/=`, `%=`,
 * `??=`), skipping quoted strings and bracketed/braced/parenthesised parts. Returns {lhs, op, rhs} or null.
 */
function findPwshAssignment(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "`") { i += 1; continue; }
    if (c === "'" || c === "‘" || c === "’") {
      let j = i + 1;
      for (; j < text.length; j += 1) {
        if (text[j] === "'" && text[j + 1] === "'") { j += 1; continue; }
        if (text[j] === "'" || text[j] === "’" || text[j] === "‘") break;
      }
      i = j;
      continue;
    }
    if (c === '"' || c === "“" || c === "”") {
      let j = i + 1;
      for (; j < text.length; j += 1) {
        if (text[j] === "`") { j += 1; continue; }
        if (text[j] === '"' && text[j + 1] === '"') { j += 1; continue; }
        if (text[j] === '"' || text[j] === "”" || text[j] === "“") break;
      }
      i = j;
      continue;
    }
    if (c === "(" || c === "{" || c === "[") depth += 1;
    else if (c === ")" || c === "}" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "=" && depth === 0) {
      if (text[i + 1] === "=") { i += 1; continue; }
      if (/[!<>]/.test(text[i - 1] || "")) continue;
      let k = i;
      while (k > 0 && /[-+*/%?]/.test(text[k - 1])) k -= 1;
      return { lhs: text.slice(0, k), op: text.slice(k, i + 1), rhs: text.slice(i + 1) };
    }
  }
  return null;
}

function classifyPwshExpression(words, st, opts, s) {
  let r = approve("PowerShell expression");
  const sub = classifySubs(words, opts, st);
  if (sub) {
    if (sub.verdict === "deny") return sub;
    r = worst(r, sub);
  }
  for (const w of words) {
    if (w.scriptblock !== null && !w.hashtable) r = worst(r, grey("script block in expression"));
    if (/^\[[^\]]+\]::/.test(w.text)) r = worst(r, grey(".NET static member access"));
    if (w.methodCall) r = worst(r, grey("method call"));
  }
  const first = words[0];
  const last = words[words.length - 1];
  // Re-read the statement verbatim so `$x=iex "a"`, `${env:X} = ...`, `$a += & "cmd"` are all seen the same way.
  const text = s && typeof s.source === "string" && Number.isInteger(first.begin) && Number.isInteger(last.end)
    ? s.source.slice(first.begin, last.end)
    : words.map((w) => w.raw || w.text).join(" ");
  const asg = findPwshAssignment(text);
  if (!asg) return r;
  for (const m of asg.lhs.matchAll(/\$\{?env:([A-Za-z_][A-Za-z0-9_]*)/gi)) {
    const ev = envNameVerdict(m[1], asg.rhs.trim().replace(/^(['"])([\s\S]*)\1$/, "$2"), st, opts.ctx);
    if (ev && ev.verdict === "deny") return deny(`$env:${m[1]} library injection`);
    if (ev) r = worst(r, grey(`sets $env:${m[1]}`));
  }
  if (/^\s*\[/.test(asg.lhs) || /\$\{(?!env:)/i.test(asg.lhs)) r = worst(r, grey("typed or provider-qualified assignment"));
  // The right-hand side is a full statement (pipeline, `& cmd`, `iex ...`, another expression): classify it as one.
  const rhs = asg.rhs.trim();
  if (rhs) {
    const inner = classifyCommand(rhs, { ...opts, dialect: "pwsh", depth: (opts.depth || 0) + 1, base: st.base, baseUnknown: st.baseUnknown });
    if (inner.verdict === "deny") return inner;
    r = worst(r, inner);
  }
  return r;
}

/** Script blocks passed to Where-Object/ForEach-Object/etc. must be pure expressions. */
function scriptblockIsPure(src, opts, st) {
  const p = parseShell(src, "pwsh");
  if (!p.ok) return false;
  for (const s of p.statements) {
    if (s.redirects.length) return false;
    const words = s.words;
    if (words.length === 0) continue;
    const first = words[0];
    // A backtick-escaped bareword (i`ex) is a command name, not an expression; only real string literals are.
    const isExpr = first.text.startsWith("$") || first.strLit || /^[-\d]/.test(first.text) || (first.hasSub && first.text.startsWith(SUB_PLACEHOLDER));
    if (isExpr) {
      // Assignments inside the block (`$x = iex ...`) are classified like top-level expression statements.
      if (classifyPwshExpression(words, st, opts, s).verdict !== "approve") return false;
    } else {
      // allow nested pure cmdlets like `Write-Output $_.Name` or `"{0}" -f $_`
      const name = lowerHead(first.text);
      if (!["write-output", "write-host", "echo"].includes(name)) return false;
    }
    for (const w of words) {
      if (w.methodCall || (w.scriptblock !== null && !w.hashtable)) return false;
      if (/^\[[^\]]+\]::/.test(w.text)) return false;
      for (const sub of w.subs) {
        const inner = classifyCommand(sub.src, { ...opts, dialect: "pwsh", depth: (opts.depth || 0) + 1, base: st.base });
        if (inner.verdict !== "approve") return false;
      }
    }
  }
  return true;
}

function changeDirectory(target, st, ctx) {
  if (!target) {
    st.base = ctx.home;
    return approve("cd home");
  }
  if (target.text === "-") { st.baseUnknown = true; return approve("cd -"); }
  if (wordIsDynamic(target) && !homeOnlyExpansion(target, ctx)) {
    st.baseUnknown = true;
    return approve("cd to dynamic directory");
  }
  const abs = resolvePath(expandHomeAndEnv(target.text, ctx), ctx, st.base);
  if (isHostCredential(ctx, abs)) {
    st.base = abs;
    return grey("cd into credential store");
  }
  st.base = abs;
  st.baseUnknown = false;
  return approve("cd");
}

function l1Statement(name, head, args, st, opts, wrappers) {
  const ctx = opts.ctx;
  const dialect = opts.dialect;

  // Executable given by path
  if (hasPathSep(head.text)) {
    const rel = head.text.replace(/\\/g, "/");
    const bin = lowerHead(head.text);
    if (/(?:^|\/)node_modules\/\.bin\/[^/]+$/.test(rel) || /(?:^|\/)vendor\/bin\/[^/]+$/.test(rel) || /(?:^|\/)\.venv\/(?:bin|Scripts)\/[^/]+$/i.test(rel) || /(?:^|\/)venv\/(?:bin|Scripts)\/[^/]+$/i.test(rel)) {
      return l1Statement(bin, { ...head, text: bin }, args, st, opts, wrappers);
    }
    if (/^(?:\.\/|\.\\)?(?:gradlew|mvnw)(?:\.bat|\.cmd)?$/i.test(head.text)) {
      const tool = bin.startsWith("gradle") ? "gradle" : "mvn";
      return l1Statement(tool, { ...head, text: tool }, args, st, opts, wrappers);
    }
    if (isVersionOrHelp(args, bin) && isInWorkspace(ctx, resolvePath(head.text, ctx, st.base))) return approve("workspace binary --version/--help");
    return grey(`executes a file by path (${head.text})`);
  }

  if (isVersionOrHelp(args, name)) return approve(`${name} ${args[0].text}`);

  // PowerShell alias normalisation (only when the dialect is pwsh)
  let n = name;
  if (dialect === "pwsh" && PS_ALIASES[n] && !/\.(?:exe|com)$/i.test(head.text)) n = PS_ALIASES[n];

  // Directory changes
  if (["cd", "chdir", "pushd", "set-location", "push-location"].includes(n)) {
    const { flags, positionals } = splitArgs(args, { dialect, valueFlags: new Set(["-path", "-literalpath"]) });
    const target = flags.find((f) => (f.name === "-path" || f.name === "-literalpath") && f.value)?.value || positionals.find((w) => !/^\/d$/i.test(w.text));
    return changeDirectory(target, st, ctx);
  }
  if (n === "popd" || n === "pop-location") { st.baseUnknown = true; return approve("popd"); }

  // Shell / interpreter re-entry with inline code
  if (SHELLS_POSIX.has(n)) {
    const idx = args.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w.text) && !w.text.startsWith("--"));
    if (idx >= 0 && args[idx + 1]) {
      return classifyCommand(args[idx + 1].text, { ...opts, dialect: "posix", depth: (opts.depth || 0) + 1, base: st.base, baseUnknown: st.baseUnknown });
    }
    if (isVersionOrHelp(args, n)) return approve(`${n} --version`);
    if (args.some((w) => w.text === "-n") && args.length >= 2) return readPaths(args.filter((w) => !w.text.startsWith("-")), st, ctx);
    return grey(`runs a shell script (${n})`);
  }
  if (SHELLS_PWSH.has(n)) {
    // Host parameters accept `-x`, `/x` and any unambiguous prefix; anything not understood is grey, and a host
    // without an inline command reads commands from stdin.
    const HOST_VALUE = ["executionpolicy", "workingdirectory", "outputformat", "inputformat", "configurationname", "settingsfile", "windowstyle", "version", "psconsolefile", "custompipename"];
    const HOST_VALUE_ALIASES = new Set(["ep", "ex", "wd", "of", "if", "w", "v", "ver"]);
    const HOST_SWITCH = ["noprofile", "nologo", "noninteractive", "sta", "mta", "login", "nop", "noprofileloadtime"];
    const inlineCode = (from) => args.slice(from).map((w) => (w.quoted ? w.text : w.raw || w.text)).join(" ");
    for (let k = 0; k < args.length; k += 1) {
      const w = args[k];
      const p = pwshHostParam(w.text);
      if (p === null || w.text === "-") {
        if (w.text === "-") return grey("PowerShell reading commands from stdin");
        // First positional: implicit -Command (Windows PowerShell) / -File (PowerShell 7).
        if (/\.ps1$/i.test(w.text)) return grey("runs a PowerShell script file");
        return classifyCommand(inlineCode(k), { ...opts, dialect: "pwsh", depth: (opts.depth || 0) + 1, base: st.base, baseUnknown: st.baseUnknown });
      }
      const hasColonValue = /:./.test(w.text.slice(1));
      if (p === "c" || (p.length >= 2 && "command".startsWith(p))) {
        const inner = hasColonValue ? [w.text.slice(w.text.indexOf(":") + 1), inlineCode(k + 1)].join(" ") : inlineCode(k + 1);
        if (inner.trim() === "-" || inner.trim() === "") return grey("PowerShell reading commands from stdin");
        return classifyCommand(inner, { ...opts, dialect: "pwsh", depth: (opts.depth || 0) + 1, base: st.base, baseUnknown: st.baseUnknown });
      }
      if ("file".startsWith(p)) return grey("runs a PowerShell script file");
      if (isPwshEncodedParam(w.text)) return grey("PowerShell encoded command");
      if (p.length >= 3 && "noexit".startsWith(p)) return grey("PowerShell -NoExit keeps an interactive session");
      if (p.length >= 2 && "interactive".startsWith(p)) return grey("interactive PowerShell");
      if (HOST_VALUE_ALIASES.has(p) || HOST_VALUE.some((v) => v.startsWith(p) && p.length >= 2)) {
        if (!hasColonValue) k += 1;
        continue;
      }
      if (HOST_SWITCH.some((v) => v.startsWith(p)) || (p.length >= 2 && "noninteractive".startsWith(p))) continue;
      return grey(`unknown PowerShell host parameter (${w.text})`);
    }
    return grey("interactive PowerShell");
  }
  if (n === "cmd") {
    const ci = args.findIndex((w) => /^\/[ck]$/i.test(w.text));
    if (ci >= 0) {
      const inner = args.slice(ci + 1).map((w) => (w.quoted ? `"${w.text}"` : w.raw || w.text)).join(" ").replace(/^"(.*)"$/s, "$1");
      return classifyCommand(inner, { ...opts, dialect: "cmd", depth: (opts.depth || 0) + 1, base: st.base, baseUnknown: st.baseUnknown });
    }
    return grey("interactive cmd");
  }

  if (n === "xargs") {
    let j = 0;
    while (j < args.length && args[j].text.startsWith("-")) {
      if (/^-(?:I|i|L|l|n|P|s|d|E|a|-max-args|-max-procs|-delimiter|-arg-file|-replace)$/.test(args[j].text)) j += 2; else j += 1;
    }
    const inner = args.slice(j);
    if (inner.length === 0) return approve("xargs echo");
    const innerName = lowerHead(inner[0].text);
    const nameOnly = ["echo", "printf", "basename", "dirname"].includes(innerName) || META_COMMANDS.has(innerName);
    if (nameOnly || READ_COMMANDS.has(innerName) || ["grep", "rg", "egrep", "fgrep"].includes(innerName)) {
      // The subcommand's own arguments (rg --pre, sort -o, ...) are vetted like a statement of their own.
      const fake = { words: inner, redirects: [], pipeline: 0, pipeIndex: 0, background: false, connector: "" };
      const ir = classifyStatement(fake, { ...st }, { ...opts, upstream: [] });
      if (ir.verdict !== "approve") return ir;
      // File names arrive on stdin: reading their content is L1 only when the producer lists workspace files.
      const fromFile = args.slice(0, j).some((w) => /^(?:-a|--arg-file)/.test(w.text));
      if (!nameOnly && (fromFile || !upstreamListsSafeFiles(opts.upstream, st, opts))) return grey(`xargs ${innerName} reads files named on stdin`);
      return approve("xargs read");
    }
    return grey(`xargs runs ${innerName}`);
  }

  // ---- version control
  if (n === "git") return classifyGit(args, st, opts);

  // ---- package managers & toolchains
  const tc = classifyToolchain(n, args, st, opts);
  if (tc) return tc;

  // ---- search
  if (["grep", "egrep", "fgrep", "rg", "ripgrep", "ag", "ack", "ugrep", "select-string", "findstr", "sift", "pt"].includes(n) || (n === "find" && dialect === "cmd")) {
    return classifySearch(n, args, st, opts);
  }
  if (n === "find" && dialect !== "cmd") return classifyFind(args, st, opts);
  if (n === "fd" || n === "fdfind") {
    if (args.some((w) => /^(?:-x|-X|--exec|--exec-batch)$/.test(w.text))) return grey("fd --exec runs commands");
    const { positionals } = splitArgs(args, { valueFlags: new Set(["-e", "--extension", "-t", "--type", "-d", "--max-depth", "-E", "--exclude", "-S", "--size", "--changed-within", "--changed-before", "-j", "--threads", "--base-directory", "--search-path", "-o", "--owner"]) });
    return readPaths(positionals.slice(1), st, ctx, "meta");
  }

  // ---- text processing with script languages
  if (n === "sed" || n === "gsed") return classifySed(args, st, opts);
  if (n === "awk" || n === "gawk" || n === "mawk" || n === "nawk") return classifyAwk(args, st, opts);
  if (n === "perl" && args.some((w) => /^-[a-z]*[ne][a-z]*$/i.test(w.text))) return grey("perl inline code");

  // ---- PowerShell cmdlets with paths
  const ps = classifyPwshCmdlet(n, args, st, opts);
  if (ps) return ps;

  // ---- cmd builtins
  if (dialect === "cmd") {
    const c = classifyCmdBuiltin(n, args, st, opts);
    if (c) return c;
  }

  // ---- generic read / meta commands
  if (READ_COMMANDS.has(n)) {
    const skip = READ_COMMANDS.get(n);
    const valueFlags = new Set(["-n", "-c", "--lines", "--bytes", "-s", "-w", "--width", "-f", "--from-file", "-t", "-k", "--key", "-o", "--output", "-d", "--delimiter", "-i", "--indent", "--arg", "--argjson", "--slurpfile", "--rawfile", "-L", "--tabsize", "-e", "-b", "-g"]);
    // yq -i is the boolean in-place switch (jq's -i does not exist), so it must not swallow the expression.
    if (n === "yq") valueFlags.delete("-i");
    const { flags, positionals } = splitArgs(args, { dialect, valueFlags });
    if (n === "sort" && flags.some((f) => f.name === "-o" || f.name === "--output")) {
      const out = flags.find((f) => f.name === "-o" || f.name === "--output").value;
      if (out) { const w = checkPathWord(out, "write", st, ctx); if (w.verdict !== "approve") return w; }
    }
    if ((n === "jq" || n === "yq") && flags.some((f) => f.name === "-i" || f.name === "--inplace" || f.name === "--in-place")) {
      return writePaths(positionals.slice(skip), st, ctx);
    }
    const fileFlags = flags.filter((f) => ["-f", "--from-file", "--slurpfile", "--rawfile"].includes(f.name) && f.value).map((f) => f.value);
    return readPaths([...positionals.slice(skip), ...fileFlags], st, ctx, "read");
  }
  if (META_COMMANDS.has(n)) {
    if (n === "mdfind") return approve("Spotlight metadata query");
    const { positionals } = splitArgs(args, { dialect, valueFlags: new Set(["-I", "--ignore", "-L", "--level", "-P", "--pattern", "-d", "--max-depth", "-B", "--block-size", "--time-style", "--format", "-c", "--printf", "-t", "--threshold", "-path", "-literalpath", "-filter", "-include", "-exclude", "-depth", "-name", "-childpath", "-parent", "-qualifier"]) });
    return readPaths(positionals, st, ctx, "meta");
  }
  if (PURE_COMMANDS.has(n)) return classifyPure(n, args, st, opts);

  // ---- file mutations
  const fm = classifyFileMutation(n, args, st, opts);
  if (fm) return fm;

  // ---- network
  if (NET_CAPABLE.has(n)) return classifyNetwork(n, args, st, opts);

  // ---- containers / clusters / hosting CLIs (read-only subsets)
  const infra = classifyInfra(n, args, st, opts);
  if (infra) return infra;

  if (["kill", "pkill", "killall", "stop-process", "taskkill", "taskkill.exe"].includes(n)) return grey(`terminates processes (${n})`);
  if (["open", "xdg-open", "start", "start-process", "invoke-item", "explorer", "code", "cursor", "subl", "idea", "vim", "vi", "nvim", "nano", "emacs"].includes(n)) return grey(`opens an application (${n})`);
  if (["source", ".", "call"].includes(n)) return grey("sources/executes a script file");
  if (["crontab", "at", "schtasks", "schtasks.exe", "register-scheduledtask", "new-scheduledtask", "launchd"].includes(n)) return grey(`scheduling (${n})`);
  if (["ssh-keygen", "ssh-add", "gpg", "security", "keychain", "cmdkey", "pass", "op", "bw", "vault", "aws", "gcloud", "az", "doctl", "flyctl", "fly", "heroku", "vercel", "netlify", "firebase", "supabase", "terraform", "tofu", "pulumi", "ansible", "ansible-playbook"].includes(n)) {
    return classifyCloudCli(n, args, st, opts);
  }
  return grey(`'${name}' is not on the L1 whitelist`);
}

function classifyPure(n, args, st, opts) {
  const ctx = opts.ctx;
  const t = args.map((w) => w.text);
  const sub = READONLY_SUBCOMMANDS[n];
  if (n in READONLY_SUBCOMMANDS) {
    if (n === "service") return /^(?:status|--status-all)$/i.test(t[1] || t[0] || "") ? approve("service status") : grey("service control");
    if (n === "sysctl") return t.some((x) => /=/.test(x) || x === "-w") ? grey("sysctl write") : approve("sysctl read");
    if (!t[0]) return n === "launchctl" || n === "systemctl" || n === "defaults" ? grey(`${n} without subcommand`) : approve(n);
    if (n === "reg" || n === "reg.exe") return /^query$/i.test(t[0]) ? approve("reg query") : grey(`reg ${t[0]}`);
    if (n === "ip") return t.some((x) => /^(?:add|del|delete|change|replace|set|flush|append)$/i.test(x)) ? grey("ip modification") : approve("ip show");
    return sub.test(t[0]) ? approve(`${n} ${t[0]}`) : grey(`${n} ${t[0]}`);
  }
  if (n === "env" || n === "printenv" || n === "set" || n === "export" || n === "declare" || n === "typeset") {
    if (n === "set" && opts.dialect !== "cmd" && t.every((x) => /^[-+][a-zA-Z]+$|^-o$|^\+o$|^(?:errexit|nounset|pipefail|xtrace|verbose|noclobber|noglob|vi|emacs)$/.test(x)) && t.length > 0) return approve("shell option");
    if (t.length === 0 || (n === "export" && t.every((x) => x === "-p"))) return grey(`dumps the whole environment (${n})`);
    if (n === "printenv") return t.some((x) => SECRETISH_NAME_RE.test(x)) ? grey("prints a secret-looking variable") : approve("printenv");
    if (n === "export" || n === "declare" || n === "typeset" || (n === "set" && opts.dialect === "cmd")) {
      let r = approve("variable assignment");
      for (const x of args) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(x.text);
        if (m) {
          const ev = envNameVerdict(m[1], x.text.slice(m[0].length), st, opts.ctx);
          if (ev && ev.verdict === "deny") return ev;
          r = worst(r, ev);
        } else if (n === "set" && opts.dialect === "cmd" && !/^\/[ap]$/i.test(x.text)) {
          // `set A` prints every variable whose name starts with A (AWS_SECRET_ACCESS_KEY, API_KEY, ...).
          r = worst(r, grey(`set ${x.text} prints all variables starting with that prefix`));
        }
      }
      return r;
    }
    return grey(`${n} with arguments`);
  }
  if (n === "history") return grey("shell history may contain secrets");
  if (["unset", "alias", "unalias", "shopt", "setopt", "bindkey", "umask", "ulimit", "renice", "local", "readonly", "jobs", "fg", "wait", "times", "set-strictmode", "set-psdebug"].includes(n)) {
    return n === "alias" && t.some((x) => x.includes("=")) ? grey("defines an alias") : approve(n);
  }
  if (n === "nice") return approve("nice");
  if (n === "lsof" || n === "ps" || n === "top" || n === "htop" || n === "btop") return approve(n);
  if (["where-object", "foreach-object", "sort-object", "select-object", "group-object", "measure-object", "format-table", "format-list", "format-wide", "format-custom", "compare-object", "tee-object"].includes(n)) {
    let r = approve(`${n} pipeline filter`);
    for (const w of args) {
      if (w.scriptblock !== null && !w.hashtable && !scriptblockIsPure(w.scriptblock, opts, st)) return grey(`${n} script block is not a pure expression`);
      if (w.hashtable && !scriptblockIsPure(w.scriptblock.replace(/[;\n]/g, " ; ").replace(/\b\w+\s*=/g, ""), opts, st)) return grey(`${n} calculated property is not pure`);
    }
    if (n === "tee-object") {
      const { flags, positionals } = splitArgs(args, { dialect: "pwsh", valueFlags: new Set(["-filepath", "-literalpath", "-variable", "-path"]) });
      const out = flags.find((f) => ["-filepath", "-literalpath", "-path"].includes(f.name))?.value || positionals[0];
      if (out) r = worst(r, writePaths([out], st, ctx));
    }
    if (n === "foreach-object" && args.some((w) => /^-(?:membername|m)$/i.test(w.text))) return grey("ForEach-Object -MemberName may invoke methods");
    return r;
  }
  if (["echo", "printf", "write-output", "write-host", "write-verbose", "write-debug", "write-information", "write-warning", "out-host", "out-string", "out-null"].includes(n)) {
    return approve(n);
  }
  if (n === "get-childitem-env") return grey("environment dump");
  return approve(n);
}

// ---------------------------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------------------------

function parseGit(args) {
  const globals = [];
  let i = 0;
  for (; i < args.length; i += 1) {
    const t = args[i].text;
    if (t === "-C" || t === "-c" || t === "--git-dir" || t === "--work-tree" || t === "--namespace" || t === "--exec-path" || t === "--super-prefix" || t === "--config-env") {
      globals.push({ flag: t, value: args[i + 1] });
      i += 1;
      continue;
    }
    if (t.startsWith("--git-dir=") || t.startsWith("--work-tree=") || t.startsWith("--exec-path=") || t.startsWith("--config-env=")) { globals.push({ flag: t.split("=")[0], value: { ...args[i], text: t.split("=").slice(1).join("=") } }); continue; }
    // Glued forms (`-ccore.fsmonitor=x`, `-C../repo`) are treated like their separate spelling.
    if (/^-c./.test(t)) { globals.push({ flag: "-c", value: { ...args[i], text: t.slice(2) } }); continue; }
    if (/^-C./.test(t)) { globals.push({ flag: "-C", value: { ...args[i], text: t.slice(2), raw: t.slice(2) } }); continue; }
    if (t.startsWith("-")) { globals.push({ flag: t }); continue; }
    break;
  }
  return { globals, sub: args[i]?.text?.toLowerCase() ?? null, rest: args.slice(i + 1) };
}

const GIT_READ = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "ls-remote", "describe", "blame", "annotate",
  "reflog", "shortlog", "cat-file", "rev-list", "merge-base", "grep", "name-rev", "for-each-ref", "count-objects",
  "whatchanged", "help", "version", "var", "show-ref", "show-branch", "cherry", "range-diff", "diff-tree", "diff-files",
  "diff-index", "check-ignore", "check-attr", "check-ref-format", "verify-commit", "verify-tag", "fsck", "log-tree",
  "difftool", "instaweb", "bugreport", "credential-cache", "column", "get-tar-commit-id", "hash-object",
]);
const GIT_LOCAL_WRITE = new Set(["add", "commit", "switch", "fetch", "mv", "apply", "init", "notes", "am", "format-patch", "bisect", "sparse-checkout", "maintenance", "gc", "prune", "repack", "pack-refs", "update-index", "lfs"]);

function classifyGit(args, st, opts) {
  const ctx = opts.ctx;
  // Any git subcommand naming a credential/personal-secret path as an argument (diff --no-index, show, add, ...) is checked.
  for (const w of args) {
    if (/[\\/~]/.test(w.text) && !/^[a-z]+:\/\//i.test(w.text) && !/^-/.test(w.text)) {
      const pr = checkPathWord(w, "read", st, ctx);
      if (pr.verdict === "deny") return pr;
      if (pr.verdict === "grey" && /personal|credential/i.test(pr.reason)) return pr;
    }
  }
  // `git show HEAD:.env`, `git cat-file -p :secrets.json` print secret file content from history.
  for (const w of args) {
    const m = /^[^:\s]*:(.+)$/.exec(w.text);
    if (m && !/^[a-z]+:\/\//i.test(w.text) && !/^[a-z]:[\\/]/i.test(w.text)) {
      if (isWorkspaceSecret(ctx, ctx.P.resolve(st.base, m[1]))) return grey(`git prints secret file content from history (${w.text})`);
    }
  }
  const g = parseGit(args);
  const local = { ...st };
  for (const gl of g.globals) {
    if (gl.flag === "-c" || gl.flag === "--config-env" || gl.flag === "--exec-path" || gl.flag === "--git-dir" || gl.flag === "--work-tree") {
      return grey(`git ${gl.flag} overrides configuration or repository location`);
    }
    if (gl.flag === "-C" && gl.value) {
      const cr = changeDirectory(gl.value, local, ctx);
      if (cr.verdict !== "approve") return cr;
    }
  }
  if (!g.sub) return approve("git");
  const sub = g.sub;
  const rest = g.rest;
  const t = rest.map((w) => w.text);
  const hasAny = (...xs) => t.some((x) => xs.includes(x) || xs.some((p) => p.endsWith("=") && x.startsWith(p)));
  if (hasAny("--output", "--output=", "-o") && ["diff", "log", "show", "format-patch", "archive"].includes(sub)) {
    const out = t.find((x) => x.startsWith("--output="))?.slice(9) ?? t[t.indexOf("--output") + 1] ?? t[t.indexOf("-o") + 1];
    if (out) { const r = checkPathWord({ text: out, raw: out, quoted: false, glob: false, expansions: [], subs: [], scriptblock: null, hasSub: false }, "write", local, ctx); if (r.verdict !== "approve") return r; }
  }
  if (hasAny("--ext-diff", "--textconv") && ["diff", "log", "show"].includes(sub)) return grey("git external diff/textconv runs configured programs");
  // Options that name a program to run on the remote side or locally, and ext:: transports.
  if (t.some((x) => /^--(?:upload-pack|receive-pack|exec)(?:=|$)/.test(x)) || ((sub === "ls-remote" || sub === "clone" || sub === "archive") && t.some((x) => /^-u/.test(x)))) {
    return grey(`git ${sub} with a custom remote program`);
  }
  if (t.some((x) => /^ext::/i.test(x))) return grey("git ext:: transport runs a command");
  if (sub === "diff" && hasAny("--no-index")) {
    // Plain file comparison: both files' contents are printed.
    const files = rest.filter((w) => !w.text.startsWith("-") || w.text === "-");
    return worst(approve("git diff --no-index"), readPaths(files, local, ctx, "read"));
  }

  if (GIT_READ.has(sub)) {
    if (sub === "fsck" && hasAny("--lost-found")) return grey("git fsck --lost-found writes");
    if (sub === "hash-object" && hasAny("-w")) return approve("git hash-object -w");
    if (sub === "difftool" || sub === "instaweb") return grey(`git ${sub} launches programs`);
    return approve(`git ${sub}`);
  }
  if (sub === "branch") {
    if (hasAny("-D", "--delete --force", "-M", "-C", "--force", "-f") || (t.includes("-d") && t.includes("--force"))) return grey("git branch force operation");
    if (hasAny("--set-upstream-to", "--set-upstream-to=", "-u", "--unset-upstream", "--edit-description")) return approve("git branch upstream");
    return approve("git branch");
  }
  if (sub === "tag") {
    if (hasAny("-d", "--delete", "-f", "--force")) return grey("git tag delete/force");
    return approve("git tag");
  }
  if (sub === "remote") {
    const action = t.find((x) => !x.startsWith("-"));
    if (!action || ["show", "get-url", "-v", "--verbose"].includes(action)) return approve("git remote (read)");
    if (["update", "prune"].includes(action)) return approve(`git remote ${action}`);
    return grey(`git remote ${action} changes push/fetch destinations`);
  }
  if (sub === "config") {
    if (hasAny("--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin", "--show-scope", "--get-urlmatch", "--name-only", "--get-color", "--get-colorbool") || /^(?:get|list)$/.test(t.find((x) => !x.startsWith("-")) || "")) return approve("git config (read)");
    const positional = t.filter((x) => !x.startsWith("-"));
    if (positional.length === 1) return approve("git config (read)");
    return grey("git config write");
  }
  if (sub === "stash") {
    const action = t.find((x) => !x.startsWith("-")) || "push";
    if (["list", "show", "push", "save", "apply", "pop", "branch", "create", "store"].includes(action)) return approve(`git stash ${action}`);
    return grey(`git stash ${action} discards stashed work`);
  }
  if (sub === "checkout") {
    if (t.includes("--") || hasAny(".", "-f", "--force", "-p", "--patch", "--ours", "--theirs", "--merge", "-m") || (t.length > 0 && t.filter((x) => !x.startsWith("-")).length > 1)) {
      return grey("git checkout overwrites working-tree files");
    }
    return approve("git checkout branch");
  }
  if (sub === "restore") {
    const staged = hasAny("--staged", "-S");
    const worktree = hasAny("--worktree", "-W");
    return staged && !worktree ? approve("git restore --staged") : grey("git restore discards working-tree changes");
  }
  if (sub === "reset") {
    if (hasAny("--hard", "--merge", "--keep")) return grey(`git reset ${t.find((x) => /^--(?:hard|merge|keep)$/.test(x))} discards work`);
    return approve("git reset (index only)");
  }
  if (sub === "clean") {
    if (hasAny("-n", "--dry-run")) return approve("git clean --dry-run");
    return grey("git clean deletes untracked files");
  }
  if (sub === "pull") {
    return hasAny("--ff-only") ? approve("git pull --ff-only") : grey("git pull merges remote changes");
  }
  if (sub === "push") {
    if (hasAny("--dry-run", "-n")) return approve("git push --dry-run");
    return grey("git push publishes commits");
  }
  if (sub === "worktree") {
    const action = t.find((x) => !x.startsWith("-"));
    if (["list", "add", "lock", "unlock", "prune", "repair"].includes(action)) {
      if (action === "add") {
        const target = rest.filter((w) => !w.text.startsWith("-"))[1];
        if (target) { const r = checkPathWord(target, "write", local, ctx); if (r.verdict !== "approve") return r; }
      }
      return approve(`git worktree ${action}`);
    }
    return grey(`git worktree ${action}`);
  }
  if (sub === "submodule") {
    const action = t.find((x) => !x.startsWith("-"));
    return ["status", "summary", "foreach"].includes(action) && action !== "foreach" ? approve(`git submodule ${action}`) : (["update", "init", "sync"].includes(action) ? approve(`git submodule ${action}`) : grey(`git submodule ${action}`));
  }
  if (sub === "rm") return t.includes("--cached") ? approve("git rm --cached") : grey("git rm deletes files");
  if (sub === "commit") {
    if (hasAny("--no-verify", "-n")) return grey("git commit --no-verify skips hooks");
    return approve("git commit");
  }
  if (["merge", "rebase", "cherry-pick", "revert", "filter-branch", "filter-repo", "replace", "update-ref", "symbolic-ref", "archive", "send-email", "request-pull", "daemon", "http-backend", "credential", "clone", "lfs"].includes(sub)) {
    if (sub === "clone") {
      if (t.some((x) => /^(?:-c|--config|--template)(?:=|$)|^-c./.test(x))) return grey("git clone with injected configuration/template");
      const target = rest.filter((w) => !w.text.startsWith("-"))[1];
      if (target) { const r = checkPathWord(target, "write", local, ctx); return r.verdict === "approve" ? approve("git clone into workspace") : r; }
      return approve("git clone into cwd");
    }
    if (["merge", "rebase", "cherry-pick", "revert"].includes(sub) && hasAny("--abort", "--continue", "--skip", "--quit")) return approve(`git ${sub} ${t[0]}`);
    return grey(`git ${sub}`);
  }
  if (GIT_LOCAL_WRITE.has(sub)) {
    // `git apply` writes wherever the patch says (--unsafe-paths, --directory) and a patch is unreviewed input.
    if (sub === "am" || sub === "lfs" || sub === "apply") return grey(`git ${sub}`);
    return approve(`git ${sub}`);
  }
  return grey(`git ${sub}`);
}

// ---------------------------------------------------------------------------------------------
// Toolchains
// ---------------------------------------------------------------------------------------------

function scriptNameSafe(name) {
  return SAFE_SCRIPT_RE.test(name) && !UNSAFE_SCRIPT_RE.test(name);
}

// Build tools and test runners take options that load configuration, plugins or code from a path, swap the shell,
// compiler or wrapper, or write build output somewhere. Each handler below parses its options against an explicit
// allowlist (the classifyCurl approach): an unknown option is never L1, and a path-valued option must resolve inside
// the workspace (or, for build output, to a writable location).

const NULL_DEVICES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "nul"]);

/** Path-looking parts of a free-text value: whole tokens, `key=/path`, `-javaagent:/path`, glued `-B/path`. */
function pathCandidates(text) {
  const out = [];
  const stripped = String(text).replace(/[a-z][a-z0-9+.-]*:\/\/[^\s,;'"]*/gi, " ");
  for (const tok of stripped.split(/[\s,;'"=()]+/)) {
    if (!tok) continue;
    const cands = [tok];
    for (let i = 2; i < tok.length; i += 1) if (tok[i] === ":") cands.push(tok.slice(i + 1));
    const glued = /^-[A-Za-z](.+)$/s.exec(tok);
    if (glued) cands.push(glued[1]);
    for (const c of cands) {
      if (/^(?:~(?:[\\/]|$)|\.\.(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/]|\$|%[A-Za-z_]+%)/.test(c) || /[\\/]\.\.(?:[\\/]|$)/.test(c)) out.push(c);
    }
  }
  return out;
}

/** The first path a free-text value refers to that is not inside the workspace (dynamic paths count), or null. */
function outsideRef(text, st, ctx) {
  for (const c of pathCandidates(text)) {
    if (NULL_DEVICES.has(c.toLowerCase())) continue;
    const expanded = expandHomeAndEnv(c, ctx);
    if (/^(?:\$|%[A-Za-z_]+%)/.test(expanded)) return c;
    if (st.baseUnknown && !isAbsoluteLike(c, ctx)) return c;
    if (!isInWorkspace(ctx, resolvePath(c, ctx, st.base))) return c;
  }
  return null;
}

/** Arguments handed through to another program: only checked for references to paths outside the workspace. */
function refsVerdict(words, st, ctx, label) {
  for (const w of words) {
    const hit = outsideRef(w.text, st, ctx);
    if (hit !== null) return grey(`${label}: argument refers to a path outside the workspace (${hit})`);
  }
  return null;
}

/** A path that the tool loads, runs or treats as its project: it must resolve inside the workspace. */
function wsPathVerdict(word, st, ctx, label) {
  const text = word?.text;
  if (!text) return grey(`${label} without a path`);
  if ((wordIsDynamic(word) && !homeOnlyExpansion(word, ctx)) || (st.baseUnknown && !isAbsoluteLike(text, ctx))) return grey(`${label}: dynamic or unresolved path (${word.raw || text})`);
  const pr = checkPathWord(word, "read", st, ctx);
  if (pr.verdict === "deny") return pr;
  if (!isInWorkspace(ctx, resolvePath(text, ctx, st.base))) return grey(`${label} points outside the workspace (${text})`);
  return null;
}

/** Does a positional look like a filesystem path (as opposed to a test name, package or target)? */
function looksLikePath(text) {
  return /^(?:\.|\/|\\|~|[A-Za-z]:[\\/]|\$)/.test(text) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(text);
}

function checkOptValue(kind, word, st, ctx, label) {
  if (kind === "any") return null;
  if (kind === "ws") return wsPathVerdict(word, st, ctx, label);
  if (kind === "refs") return refsVerdict([word], st, ctx, label);
  if (kind === "out") {
    const r = checkPathWord(word, "write", st, ctx);
    return r.verdict === "approve" ? null : r;
  }
  if (typeof kind === "function") return kind(word, st, ctx, label);
  return grey(`${label} is not on the L1 option list`);
}

/** Build an option map: `bool`/`opt`/`optnum`/`grey` are space-separated names, `value` maps a name to a value kind. */
function optMap({ bool = "", opt = "", optnum = "", grey: greyNames = "", value = {} } = {}) {
  const m = new Map();
  for (const [names, kind] of [[bool, "bool"], [opt, "opt"], [optnum, "optnum"], [greyNames, "grey"]]) {
    for (const n of names.split(/\s+/)) if (n) m.set(n, kind);
  }
  for (const [n, kind] of Object.entries(value)) m.set(n, kind);
  return m;
}

/**
 * Parse argv against an option allowlist.
 *   long: Map name -> kind. Words starting with `--` (and, without `short`, any `-word`) are looked up whole, with an
 *         optional `=value`. Kinds: "bool" (no value), "opt" (bare or `=value`), "optnum" (bare, `=N` or a following
 *         number), "grey" (never L1), "rest" (everything after it is handed to the program), or a value kind.
 *   short: Map letter -> kind for clustered short options (`-xvs`, `-j8`, `-ra`).
 *   prefix: [[RegExp, kind]] tried first on every word; group 1 is a glued value (`-DKEY=V`, `/p:X=1`).
 *   singleDash: long names are spelled with one dash (Go); `--name` is accepted as an alias.
 *   afterDashDash: "passthrough" (default: words after `--` go to the program being run) or "positional".
 *   stopAt: stop option parsing after the first positional; the remaining words are returned as `passthrough`.
 * Value kinds: "any", "ws" (path inside the workspace), "out" (writable path), "refs" (free text without outside
 * paths) or a function(word, st, ctx, label) -> verdict|null.
 * Returns { verdict } for an unknown option or unsafe value, else { positionals, passthrough, seen, dashdash }.
 */
function parseToolArgs(args, spec, st, ctx, label) {
  const positionals = [];
  const seen = new Set();
  let passthrough = [];
  let dashdash = false;
  const fail = (verdict) => ({ verdict });
  const takeValue = (k, w, glued, name) => {
    if (glued !== undefined && glued !== "") return { value: { ...w, text: glued, raw: glued }, next: k };
    const value = args[k + 1];
    return value ? { value, next: k + 1 } : { error: grey(`${label} ${name} without a value`) };
  };
  for (let k = 0; k < args.length; k += 1) {
    const w = args[k];
    const x = w.text;
    if (x === "--") {
      dashdash = true;
      if (spec.afterDashDash === "positional") positionals.push(...args.slice(k + 1));
      else passthrough = args.slice(k + 1);
      break;
    }
    let matched = false;
    for (const [re, kind] of spec.prefix || []) {
      const m = re.exec(x);
      if (!m) continue;
      matched = true;
      seen.add(x);
      if (kind === "bool") break;
      if (kind === "grey") return fail(grey(`${label} ${x} is not on the L1 option list`));
      if (kind === "opt") {
        if (m[1]) { const v = refsVerdict([{ ...w, text: m[1], raw: m[1] }], st, ctx, `${label} ${x}`); if (v) return fail(v); }
        break;
      }
      const tv = takeValue(k, w, m[1], x);
      if (tv.error) return fail(tv.error);
      k = tv.next;
      const v = checkOptValue(kind, tv.value, st, ctx, `${label} ${x}`);
      if (v) return fail(v);
      break;
    }
    if (matched) continue;
    if (x === "-" || !x.startsWith("-")) {
      positionals.push(w);
      if (spec.stopAt) { passthrough = args.slice(k + 1); break; }
      continue;
    }
    if (spec.short && !x.startsWith("--")) {
      for (let c = 1; c < x.length; c += 1) {
        const letter = x[c];
        const kind = spec.short.get(letter);
        if (kind === undefined) return fail(grey(`${label} -${letter} is not on the L1 option list`));
        seen.add(`-${letter}`);
        if (kind === "bool") continue;
        if (kind === "grey") return fail(grey(`${label} -${letter} is not on the L1 option list`));
        const glued = x.slice(c + 1);
        if (kind === "optnum") {
          if (glued && !/^\d+(?:\.\d+)?$/.test(glued)) return fail(grey(`${label} -${letter}${glued}`));
          if (!glued && /^\d+(?:\.\d+)?$/.test(args[k + 1]?.text || "")) k += 1;
          break;
        }
        if (kind === "opt") {
          if (glued) { const v = refsVerdict([{ ...w, text: glued, raw: glued }], st, ctx, `${label} -${letter}`); if (v) return fail(v); }
          break;
        }
        const tv = takeValue(k, w, glued.replace(/^=/, ""), `-${letter}`);
        if (tv.error) return fail(tv.error);
        k = tv.next;
        const v = checkOptValue(kind, tv.value, st, ctx, `${label} -${letter}`);
        if (v) return fail(v);
        break;
      }
      continue;
    }
    const eq = x.indexOf("=");
    let name = eq > 0 ? x.slice(0, eq) : x;
    if (spec.singleDash && name.startsWith("--")) name = name.slice(1);
    const kind = spec.long.get(name);
    if (kind === undefined) return fail(grey(`${label} ${name} is not on the L1 option list`));
    seen.add(name);
    const glued = eq > 0 ? x.slice(eq + 1) : undefined;
    if (kind === "bool") { if (glued !== undefined) return fail(grey(`${label} ${name} takes no value`)); continue; }
    if (kind === "grey") return fail(grey(`${label} ${name} is not on the L1 option list`));
    if (kind === "rest") { passthrough = args.slice(k + 1); break; }
    if (kind === "opt") {
      if (glued !== undefined) { const v = refsVerdict([{ ...w, text: glued, raw: glued }], st, ctx, `${label} ${name}`); if (v) return fail(v); }
      continue;
    }
    if (kind === "optnum") {
      if (glued !== undefined && !/^\d+(?:\.\d+)?$/.test(glued)) return fail(grey(`${label} ${x}`));
      if (glued === undefined && /^\d+(?:\.\d+)?$/.test(args[k + 1]?.text || "")) k += 1;
      continue;
    }
    const tv = takeValue(k, w, glued, name);
    if (tv.error) return fail(tv.error);
    k = tv.next;
    const v = checkOptValue(kind, tv.value, st, ctx, `${label} ${name}`);
    if (v) return fail(v);
  }
  return { positionals, passthrough, seen, dashdash };
}

function classifyJsDevTool(tool, rest, st, opts) {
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

function classifyNodePm(pm, args, st, opts) {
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

// node: `node --test` runs the workspace's own test discovery or named workspace test files (like `npm test`); a file
// outside the workspace runs like `node <script>`. Reporters other than the built-in ones are modules node loads.
const NODE_TEST_SPEC = {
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

const NPX_SPEC = { long: optMap({ bool: "--yes -y --no --quiet -q --silent --prefer-offline --prefer-online --offline --ignore-existing --no-install --bun --verbose", value: { "--loglevel": "any" } }), stopAt: true };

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
// Compiler options that load code or replace parts of the toolchain.
const TOOLCHAIN_FLAG_RE = /(?:^|[\s,])-(?:fplugin|B|wrapper|specs|Xclang|Xplugin|load|-plugin|plugin|-sysroot|isysroot|fuse-ld)/;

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
const CTEST_SPEC = {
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
const NINJA_SPEC = {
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
function classifyBazel(n, args, st, opts) {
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
const GRADLE_SPEC = {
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
const MVN_SPEC = {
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
const MSBUILD_PREFIX = [
  [/^[-/](?:p|property):([\s\S]+)$/i, msbuildProp],
  [/^[-/](?:t|target):([\s\S]+)$/i, "any"],
  [/^[-/](?:bl|binarylogger):([\s\S]+)$/i, "out"],
  [/^[-/](?:clp|consoleloggerparameters):([\s\S]+)$/i, "any"],
  [/^[-/](?:warnaserror|warnnotaserror|nowarn|warnasmessage)[:=]([\s\S]+)$/i, "any"],
  [/^[-/](?:m|maxcpucount)(?::\d+)?$/i, "bool"],
  [/^[-/](?:v|verbosity):\w+$/i, "bool"],
  [/^[-/](?:nologo|restore|graph|ds|detailedsummary|warnaserror|err|nr(?::\w+)?|nodereuse(?::\w+)?|tl(?::\w+)?|terminallogger(?::\w+)?|bl|binarylogger|noconlog|noconsolelogger|interactive(?::\w+)?)$/i, "bool"],
];
function dotnetSpec(sub) {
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
function classifyDotnetBuild(label, args, spec, st, ctx) {
  if (args.some((w) => w.text.startsWith("@"))) return grey(`${label} reads a response file`);
  const r = parseToolArgs(args, spec, st, ctx, label);
  if (r.verdict) return r.verdict;
  for (const w of r.positionals) { const v = wsPathVerdict(w, st, ctx, `${label} project`); if (v) return v; }
  return refsVerdict(r.passthrough, st, ctx, label) || approve(label);
}

function classifyCmake(args, st, opts) {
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

function classifyCargo(args, st, opts) {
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

function classifyGo(args, st, opts) {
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

function classifyMake(n, args, st, opts) {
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

function classifyToolchain(n, args, st, opts) {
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

// ---------------------------------------------------------------------------------------------
// Search & find & sed & awk
// ---------------------------------------------------------------------------------------------

function classifySearch(n, args, st, opts) {
  const ctx = opts.ctx;
  const dialect = opts.dialect;
  if ((n === "rg" || n === "ripgrep") && args.some((w) => /^--pre(?:=|$)/.test(w.text) || w.text === "--search-zip" && false)) return grey("rg --pre runs a preprocessor");
  if (n === "select-string") {
    const { flags, positionals } = splitArgs(args, { dialect: "pwsh", valueFlags: new Set(["-pattern", "-path", "-literalpath", "-include", "-exclude", "-encoding", "-context", "-culture"]) });
    const paths = flags.filter((f) => ["-path", "-literalpath"].includes(f.name) && f.value).map((f) => f.value);
    const hasPattern = flags.some((f) => f.name === "-pattern");
    paths.push(...positionals.slice(hasPattern ? 0 : 1));
    return readPaths(paths, st, ctx, "read");
  }
  if (n === "findstr" || (n === "find" && dialect === "cmd")) {
    const pos = args.filter((w) => !/^\/[a-z:]/i.test(w.text) || /^\/[cg]:/i.test(w.text));
    const files = [];
    let patternSeen = n === "findstr" ? args.some((w) => /^\/c:/i.test(w.text)) : false;
    for (const w of pos) {
      if (/^\/[gf]:/i.test(w.text)) { files.push({ ...w, text: w.text.slice(3) }); continue; }
      if (/^\/c:/i.test(w.text)) continue;
      if (!patternSeen) { patternSeen = true; continue; }
      files.push(w);
    }
    return readPaths(files, st, ctx, "read");
  }
  const valueFlags = new Set([
    "-e", "--regexp", "-f", "--file", "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "-A", "-B", "-C",
    "--after-context", "--before-context", "--context", "-m", "--max-count", "--max-depth", "-d", "--include", "--exclude",
    "--exclude-dir", "--include-dir", "-j", "--threads", "--max-filesize", "-M", "--max-columns", "--color", "--colors",
    "--sort", "--sortr", "--type-add", "--encoding", "-E", "--replace", "-r", "--ignore-file", "--path-separator",
    "--field-match-separator", "--field-context-separator", "--context-separator", "--label", "-D", "--devices", "--binary-files",
  ]);
  // grep -r is boolean while rg -r is --replace; normalise per tool.
  if (["grep", "egrep", "fgrep", "ugrep"].includes(n)) { valueFlags.delete("-r"); valueFlags.delete("-E"); valueFlags.delete("-T"); }
  const { flags, positionals } = splitArgs(args, { dialect, valueFlags });
  const patternFromFlag = flags.some((f) => ["-e", "--regexp", "-f", "--file"].includes(f.name));
  const fileFlags = flags.filter((f) => ["-f", "--file", "--ignore-file"].includes(f.name) && f.value).map((f) => f.value);
  const paths = positionals.slice(patternFromFlag ? 0 : 1);
  if (n === "rg" && flags.some((f) => f.name === "--files")) paths.unshift(...positionals.slice(0, patternFromFlag ? 0 : 1));
  return searchPathVerdict(paths, fileFlags, st, ctx);
}

function searchPathVerdict(paths, fileFlags, st, ctx) {
  // Searching prints file content, so host credential stores are denied; workspace secrets are fine to search
  // (the agent sees matching lines, the same exposure as the native grep tool).
  let r = approve("search");
  for (const w of paths) {
    const pr = checkPathWord(w, "read", st, ctx);
    if (pr.verdict === "deny") return pr;
    if (pr.verdict === "grey" && !/secret file content/.test(pr.reason)) r = worst(r, pr);
  }
  for (const w of fileFlags) {
    const pr = checkPathWord(w, "read", st, ctx);
    if (pr.verdict === "deny") return pr;
    r = worst(r, pr);
  }
  return r;
}

const PLAIN_WORD = (text) => ({ text, raw: text, quoted: false, glob: false, expansions: [], subs: [], scriptblock: null, hasSub: false });

/**
 * A directory whose files may be content-read in bulk (find -exec cat, ... | xargs cat): readable without a
 * credential/secret hit and neither $HOME nor one of its ancestors (which would sweep in ~/.ssh and friends).
 */
function bulkReadRootSafe(w, st, ctx) {
  if (wordIsDynamic(w) && !homeOnlyExpansion(w, ctx)) return false;
  if (st.baseUnknown && !isAbsoluteLike(w.text, ctx)) return false;
  if (checkPathWord(w, "read", st, ctx).verdict !== "approve") return false;
  const abs = resolvePath(expandHomeAndEnv(w.text, ctx), ctx, st.base);
  const homes = [ctx.home, realpathMaybe(ctx, ctx.home)].filter(Boolean);
  return !homes.some((h) => isAncestorOrSame(ctx, abs, h));
}

function findRoots(args) {
  const t = args.map((w) => w.text);
  const firstExpr = t.findIndex((x) => /^[-(!]/.test(x) && !/^-(?:H|L|P|O\d|D)$/.test(x));
  return args.slice(0, firstExpr < 0 ? args.length : firstExpr).filter((w) => !/^-(?:H|L|P)$/.test(w.text));
}

/** True when every upstream pipeline stage only produces names of workspace files (or filters such names). */
function upstreamListsSafeFiles(upstream, st, opts) {
  if (!upstream || upstream.length === 0) return false;
  const ctx = opts.ctx;
  const dialect = opts.dialect;
  const rootsOk = (ws) => (ws.length ? ws : [PLAIN_WORD(".")]).every((w) => bulkReadRootSafe(w, st, ctx));
  return upstream.every((o) => {
    if (o.redirects.some((r) => r.target && r.op.startsWith("<"))) return false;
    const { words } = stripPrefixes(o.words, dialect);
    if (words.length === 0 || wordIsDynamic(words[0])) return false;
    const name = lowerHead(words[0].text);
    const rest = words.slice(1);
    const t = rest.map((w) => w.text);
    if (name === "git") {
      const g = parseGit(rest);
      if (g.globals.length) return false;
      const rt = g.rest.map((w) => w.text);
      return g.sub === "ls-files" || (["diff", "show", "log"].includes(g.sub) && rt.some((x) => /^--name-(?:only|status)$/.test(x)))
        || (g.sub === "grep" && rt.some((x) => /^(?:-l|--files-with-matches|--name-only|-L|--files-without-match)$/.test(x)))
        || (g.sub === "ls-tree" && rt.includes("--name-only"));
    }
    if (name === "find") return rootsOk(findRoots(rest));
    if (name === "fd" || name === "fdfind") return !t.some((x) => /^(?:-x|-X|--exec|--exec-batch)$/.test(x)) && rootsOk(rest.filter((w) => !w.text.startsWith("-")).slice(1));
    if (name === "ls") return rootsOk(rest.filter((w) => !w.text.startsWith("-")));
    if (["grep", "egrep", "fgrep", "rg"].includes(name)) {
      const listing = t.some((x) => /^(?:--files|--files-with-matches|--files-without-match|-[a-zA-Z]*[lL][a-zA-Z]*)$/.test(x));
      const { positionals } = splitArgs(rest, { dialect, valueFlags: new Set(["-e", "--regexp", "-f", "--file", "-g", "--glob", "-t", "--type", "-m", "--max-count", "-A", "-B", "-C", "--max-depth", "-d"]) });
      const patternGiven = !t.includes("--files") && !t.some((x) => /^(?:-e|--regexp|-f|--file)(?:=|$)/.test(x));
      const files = positionals.slice(patternGiven ? 1 : 0);
      if (listing) return rootsOk(files);
      // A pure line filter over the names coming from the previous stage.
      return files.length === 0 && !t.some((x) => /^-[a-zA-Z]*[rR]/.test(x) || x === "--recursive");
    }
    if (["sort", "uniq", "head", "tail"].includes(name)) {
      const { positionals } = splitArgs(rest, { dialect, valueFlags: new Set(["-n", "-c", "-k", "-t", "--lines", "--bytes", "--key", "-f", "-s", "-w"]) });
      return positionals.length === 0 && !t.some((x) => /^(?:-o|--output)/.test(x));
    }
    return false;
  });
}

function classifyFind(args, st, opts) {
  const ctx = opts.ctx;
  const t = args.map((w) => w.text);
  for (let k = 0; k < t.length; k += 1) {
    if (/^-(?:exec|execdir|ok|okdir)$/.test(t[k])) {
      // find ... -exec <cmd> {} \;  -> classify the inner command conservatively
      const end = t.findIndex((x, j) => j > k && (x === ";" || x === "+" || x === "\\;"));
      const inner = args.slice(k + 1, end < 0 ? undefined : end).filter((w) => w.text !== "{}");
      const innerName = lowerHead(inner[0]?.text || "");
      const nameOnly = ["echo", "printf", "basename", "dirname"].includes(innerName) || META_COMMANDS.has(innerName);
      if (nameOnly || READ_COMMANDS.has(innerName) || ["grep", "rg"].includes(innerName)) {
        // The inner command's own arguments are vetted, and content reads need roots that exclude $HOME.
        const fake = { words: inner, redirects: [], pipeline: 0, pipeIndex: 0, background: false, connector: "" };
        const ir = classifyStatement(fake, { ...st }, { ...opts, upstream: [] });
        if (ir.verdict !== "approve") return ir.verdict === "deny" ? ir : grey(`find -exec ${innerName}: ${ir.reason}`);
        const roots = findRoots(args);
        if (!nameOnly && !(roots.length ? roots : [PLAIN_WORD(".")]).every((w) => bulkReadRootSafe(w, st, ctx))) return grey(`find -exec ${innerName} reads files under a home-level or sensitive root`);
        k = end < 0 ? t.length : end;
        continue;
      }
      return grey(`find -exec ${innerName}`);
    }
    if (/^-(?:fprint|fprint0|fprintf|fls)$/.test(t[k])) {
      const pr = checkPathWord(args[k + 1] || { text: "" }, "write", st, ctx);
      if (pr.verdict !== "approve") return pr;
    }
  }
  const firstExpr = t.findIndex((x) => /^[-(!]/.test(x) && !/^-(?:H|L|P|O\d|D)$/.test(x));
  const rootsWords = args.slice(0, firstExpr < 0 ? args.length : firstExpr).filter((w) => !/^-(?:H|L|P)$/.test(w.text));
  if (t.includes("-delete")) {
    let r = approve("find -delete");
    for (const w of rootsWords.length ? rootsWords : [{ text: ".", raw: ".", quoted: false, glob: false, expansions: [], subs: [], scriptblock: null, hasSub: false }]) {
      r = worst(r, checkPathWord(w, "delete", st, ctx));
    }
    return r.verdict === "approve" ? r : grey("find -delete");
  }
  return readPaths(rootsWords, st, ctx, "meta");
}

function classifySed(args, st, opts) {
  const ctx = opts.ctx;
  const t = args.map((w) => w.text);
  let inPlace = false;
  const scripts = [];
  const files = [];
  let scriptFromFlag = false;
  for (let k = 0; k < args.length; k += 1) {
    const x = t[k];
    if (x === "-i" || x.startsWith("-i") && !x.startsWith("-i=") && /^-i[^a-z]?/.test(x) || x === "--in-place" || x.startsWith("--in-place=") || x === "-I") {
      inPlace = true;
      // BSD sed: `-i ''` / `-i .bak`
      if ((x === "-i" || x === "-I") && (t[k + 1] === "" || /^\.\w+$/.test(t[k + 1] || "")) && args[k + 1]?.quoted !== undefined) {
        if (t[k + 1] === "" || /^\.\w+$/.test(t[k + 1])) k += 1;
      }
      continue;
    }
    if (/^-[nrEsuz]+i/.test(x)) { inPlace = true; continue; } // -Ei, -ni.bak: everything after `i` is the suffix
    if (/^-[nrEsuz]+$/.test(x) || x === "--quiet" || x === "--silent" || x === "--regexp-extended" || x === "--posix" || x === "--debug" || x === "--null-data" || x === "--separate") {
      if (/i/.test(x.slice(1))) inPlace = true;
      continue;
    }
    if (x === "-e" || x === "--expression") { scripts.push(t[k + 1] || ""); scriptFromFlag = true; k += 1; continue; }
    // A sed script file can hold e/w/r commands we cannot see.
    if (x === "-f" || x === "--file" || x.startsWith("--file=")) return grey("sed runs a script file");
    if (x.startsWith("--expression=")) { scripts.push(x.slice(13)); scriptFromFlag = true; continue; }
    if (/^-[nrEsuz]*e./.test(x)) { scripts.push(x.slice(x.indexOf("e") + 1)); scriptFromFlag = true; continue; } // glued -e'script'
    if (/^-[nrEsuz]*e$/.test(x)) { scripts.push(t[k + 1] || ""); scriptFromFlag = true; k += 1; continue; } // -ne 'script'
    if (/^-[nrEsuz]*f/.test(x)) return grey("sed runs a script file");
    if (/^-[nrEsuz]*l/.test(x) || x === "--line-length" || x.startsWith("--line-length=")) { if (/^-[nrEsuz]*l$/.test(x) || x === "--line-length") k += 1; continue; }
    if (x === "--sandbox" || x === "--follow-symlinks" || x === "--unbuffered" || x === "--binary" || x === "-b") continue;
    if (x.startsWith("-") && x.length > 1) return grey(`sed option ${x} is not on the L1 list`);
    if (!scriptFromFlag && scripts.length === 0) { scripts.push(x); continue; }
    files.push(args[k]);
  }
  for (const s of scripts) {
    if (/(?:^|[;{}\n])\s*(?:\d+|\$|\/(?:[^/\\]|\\.)*\/)?(?:\s*,\s*(?:\d+|\$|\/(?:[^/\\]|\\.)*\/))?\s*!?\s*[wWe](?:\s|$)|\/[gpiImMe0-9]*[we](?:\s|$|;)|s(.)(?:(?!\1).|\\.)*\1(?:(?!\1).|\\.)*\1[gpiImM0-9]*e/.test(s)) {
      return grey("sed script writes files or executes commands");
    }
    // r/R read another file into the output; e/w/W after any address form (`1~2e`, `\%x%e`, `/re/Ie`). A lone
    // e/w/W/r/R letter after an address character or separator is treated as such a command (fail closed).
    const fileCmd = /(?:^|[;{}\n!,$/%~0-9IM\s])([rR])(?:\s+|(?=[/~.]))([^\n;]*)/.exec(s);
    if (fileCmd && fileCmd[2].trim()) {
      const pr = checkPathWord(PLAIN_WORD(fileCmd[2].trim()), "read", st, ctx);
      return pr.verdict === "deny" ? pr : grey(`sed script reads another file (${fileCmd[2].trim()})`);
    }
    if (/(?:^|[;{}\n!,$/%~0-9IM\s])[ewW](?:\s|$)/.test(s)) return grey("sed script may write files or execute commands");
  }
  if (inPlace) return writePaths(files.filter(Boolean), st, ctx);
  return readPaths(files.filter(Boolean), st, ctx, "read");
}

function classifyAwk(args, st, opts) {
  const ctx = opts.ctx;
  const t = args.map((w) => w.text);
  let program = null;
  const files = [];
  for (let k = 0; k < args.length; k += 1) {
    const x = t[k];
    if (x === "-F" || x === "-v" || x === "--assign" || x === "--field-separator") { k += 1; continue; }
    if (/^-[Fv]./.test(x)) continue;
    // A program file can do anything a program string can (system(), getline, redirections).
    if (x === "-f" || x === "--file" || /^-f./.test(x) || x.startsWith("--file=")) return grey("awk runs a program file");
    if (x === "-e" || x === "--source" || x.startsWith("--source=")) {
      const src = x.startsWith("--source=") ? x.slice(9) : t[k + 1] || "";
      if (!x.startsWith("--source=")) k += 1;
      program = (program || "") + "\n" + src;
      continue;
    }
    if (x === "-i" || x === "--include" || x === "-l" || x === "--load" || x === "-E" || x === "--exec" || /^-[ilE]./.test(x)) return grey("awk extension/include");
    if (x.startsWith("-") && x.length > 1 && x !== "-") continue;
    if (program === null) { program = x; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(x)) continue;
    files.push(args[k]);
  }
  if (program && /\bsystem\s*\(|\|\s*getline|getline\s*<|\bprint[f]?\b[^;{}]*?(?:>{1,2}|\|)\s*["$a-zA-Z_(]|\bclose\s*\(|\bfflush\s*\(\s*"|"\s*\|\s*&?\s*(?:sh|bash)|\|&/.test(program)) {
    return grey("awk program runs commands or writes files");
  }
  // `getline var < "file"` reads arbitrary files; ENVIRON exposes secrets; @include/@load pull in code.
  if (program && (/\bgetline\b[^;{}\n]*</.test(program) || /\bENVIRON\b|\bPROCINFO\b/.test(program) || /@(?:include|load|namespace)\b/.test(program))) {
    return grey("awk program reads other files, the environment or extensions");
  }
  return readPaths(files.filter(Boolean), st, ctx, "read");
}

// ---------------------------------------------------------------------------------------------
// PowerShell cmdlets with path parameters
// ---------------------------------------------------------------------------------------------

const PS_VERBS = new Set(["get", "set", "new", "remove", "add", "clear", "copy", "move", "rename", "test", "resolve", "split", "join", "select", "sort", "group", "measure", "format", "convertto", "convertfrom", "compare", "out", "write", "invoke", "start", "stop", "restart", "import", "export", "expand", "compress", "enter", "exit", "register", "unregister", "install", "uninstall", "update", "find", "show", "read", "wait", "trace", "debug", "confirm", "push", "pop", "unblock", "tee", "where", "foreach", "suspend", "resume", "enable", "disable", "protect", "unprotect", "grant", "revoke", "block", "save", "send", "receive", "connect", "disconnect", "mount", "dismount", "initialize", "reset", "optimize", "repair", "publish", "unpublish", "use", "lock", "unlock"]);

const PS_PATH_PARAMS = new Set(["-path", "-literalpath", "-lp", "-pspath", "-filepath", "-destination", "-target", "-value", "-name", "-newname", "-itemtype", "-type", "-filter", "-include", "-exclude", "-encoding", "-depth", "-delimiter", "-totalcount", "-head", "-first", "-tail", "-last", "-readcount", "-stream", "-credential", "-attributes", "-property", "-inputobject", "-width", "-algorithm", "-pattern", "-context"]);

function psArgs(args) {
  return splitArgs(args, { dialect: "pwsh", valueFlags: PS_PATH_PARAMS, attachedValue: false });
}

/** Value of the first flag naming one of `names` (canonical, or an ambiguous abbreviation that could mean one). */
function psFlagValue(flags, ...names) {
  const set = new Set(names);
  for (const f of flags) {
    if (set.has(f.name) || (f.candidates || []).some((c) => set.has(c))) {
      if (f.value) return f.value;
    }
  }
  return null;
}

/** Every value bound to one of `names` plus every positional: PowerShell binds `a, b` arrays and later positionals too. */
function psPathArgs(flags, positionals, ...names) {
  const set = new Set(names);
  const vals = flags.filter((f) => f.value && (set.has(f.name) || (f.candidates || []).some((c) => set.has(c)))).map((f) => f.value);
  return [...vals, ...positionals];
}

function classifyPwshCmdlet(n, args, st, opts) {
  const ctx = opts.ctx;
  if (PURE_COMMANDS.has(n)) return null;
  // Cmdlets only exist when agy runs commands through PowerShell (Windows); under bash/zsh they are unknown commands.
  if (opts.dialect !== "pwsh") return null;
  if (!/^[a-z]+-[a-z]+$/i.test(n) && !(opts.dialect === "pwsh" && ["mkdir", "md"].includes(n))) return null;
  const { flags, positionals } = psArgs(args);
  const PATH_PARAMS = ["-path", "-literalpath", "-lp", "-pspath"];
  const pathOf = () => psFlagValue(flags, ...PATH_PARAMS) || positionals[0];
  // Every path-ish argument: `Get-Content a.txt, b.txt`, abbreviated parameters whose value stayed positional, ...
  const allPaths = (...names) => psPathArgs(flags, positionals, ...(names.length ? names : PATH_PARAMS));
  const envItems = (ws) => {
    const env = ws.filter((w) => /^env:/i.test(w.text));
    if (env.length === 0) return null;
    if (env.length < ws.length) return grey("mixes env: items and paths");
    return env.some((w) => SECRETISH_NAME_RE.test(w.text)) ? grey("reads a secret-looking env var") : approve("env read");
  };
  switch (n) {
    case "get-content": {
      const ps = allPaths();
      const env = envItems(ps);
      if (env) return env;
      return ps.length ? readPaths(ps, st, ctx, "read") : approve("Get-Content (pipeline)");
    }
    case "get-childitem": {
      const ps = allPaths();
      const p = ps[0];
      if (ps.length === 1 && /^env:\\?$/i.test(p.text)) return grey("environment dump");
      if (ps.length === 1 && /^env:/i.test(p.text)) return approve("env item");
      if (ps.length === 1 && /^(?:hk(?:lm|cu|cr|u|cc):|registry::|cert:|variable:|function:|alias:|wsman:)/i.test(p.text)) return /^cert:/i.test(p.text) ? grey("certificate store") : approve("provider listing");
      if (ps.some((w) => /^(?:env|cert):/i.test(w.text))) return grey("provider listing mixed with paths");
      return ps.length ? readPaths(ps, st, ctx, "meta") : approve("Get-ChildItem");
    }
    case "get-item": case "get-itemproperty": case "get-itempropertyvalue": case "test-path": case "resolve-path": case "split-path": case "join-path": case "get-acl": case "get-filehash": case "format-hex": {
      const ps = allPaths();
      const env = envItems(ps);
      if (env) return env;
      if (n === "join-path" || n === "split-path") return approve(n);
      return ps.length ? readPaths(ps, st, ctx, n === "get-filehash" || n === "format-hex" ? "read" : "meta") : approve(n);
    }
    case "select-string": return classifySearch("select-string", args, st, opts);
    case "set-content": case "add-content": case "out-file": case "clear-content": case "export-csv": case "export-clixml": case "set-itemproperty": case "new-itemproperty": case "remove-itemproperty": {
      const ps = allPaths("-path", "-literalpath", "-lp", "-pspath", "-filepath");
      if (n.endsWith("itemproperty") && ps.some((p) => /^(?:hk(?:lm|cu|cr|u|cc):|registry::)/i.test(p.text))) return grey("registry write");
      return ps.length ? writePaths(ps, st, ctx) : grey(`${n} without target path`);
    }
    case "new-item": case "mkdir": case "md": {
      const p = psFlagValue(flags, "-path", "-literalpath", "-lp") || positionals[0];
      const name = psFlagValue(flags, "-name");
      const type = (psFlagValue(flags, "-itemtype", "-type")?.text || "").toLowerCase();
      if (/symboliclink|junction|hardlink/.test(type)) {
        const target = psFlagValue(flags, "-target", "-value");
        let r = p ? writePaths([p], st, ctx) : approve("link in cwd");
        if (target) r = worst(r, checkPathWord(target, "meta", st, ctx));
        return r;
      }
      const target = name && p ? { ...p, text: ctx.P.join(p.text, name.text) } : (p || name);
      return target ? writePaths([target], st, ctx) : approve("New-Item in cwd");
    }
    case "copy-item": case "move-item": case "rename-item": {
      // Positional binding: Path (0, may be an array), Destination/NewName (1).
      const pathFlag = psFlagValue(flags, ...PATH_PARAMS);
      const dstFlag = psFlagValue(flags, "-destination", "-newname");
      let srcs;
      let dsts;
      if (pathFlag) { srcs = [pathFlag]; dsts = dstFlag ? [dstFlag, ...positionals] : positionals; }
      else if (dstFlag) { srcs = positionals; dsts = [dstFlag]; }
      else { srcs = positionals.length > 1 ? positionals.slice(0, -1) : positionals; dsts = positionals.length > 1 ? positionals.slice(-1) : []; }
      let r = approve(n);
      for (const src of srcs) {
        r = worst(r, checkPathWord(src, n === "copy-item" ? "read" : "delete", st, ctx));
        if (r.verdict === "deny") return r;
      }
      if (n === "move-item" || n === "rename-item") {
        r = approve(n);
        for (const src of srcs) r = worst(r, checkPathWord(src, "write", st, ctx));
      }
      const src0 = srcs[0];
      for (const dst of dsts) r = worst(r, n === "rename-item" && src0 ? checkPathWord({ ...dst, text: ctx.P.join(ctx.P.dirname(src0.text), dst.text) }, "write", st, ctx) : checkPathWord(dst, "write", st, ctx));
      return r;
    }
    case "remove-item": {
      const targets = allPaths("-path", "-literalpath", "-lp", "-pspath");
      const recursive = flags.some((f) => /^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?$/.test(f.name));
      let r = approve("Remove-Item");
      for (const w of targets) {
        if (/^env:/i.test(w.text)) continue;
        r = worst(r, checkPathWord(w, recursive || w.glob ? "delete" : "write", st, ctx));
      }
      return targets.length ? r : grey("Remove-Item without path");
    }
    case "expand-archive": case "compress-archive": {
      const dst = psFlagValue(flags, "-destinationpath", "-destination") || positionals[1];
      const src = pathOf();
      let r = approve(n);
      if (src) r = worst(r, checkPathWord(src, "read", st, ctx));
      if (dst) r = worst(r, checkPathWord(dst, "write", st, ctx));
      return r;
    }
    case "invoke-webrequest": case "invoke-restmethod": return classifyNetwork(n, args, st, opts);
    case "start-process": return grey("Start-Process launches programs");
    case "invoke-command": case "invoke-item": case "start-job": case "start-threadjob": case "new-pssession": case "enter-pssession": case "add-type": case "import-module": case "install-module": case "install-package": case "register-packagesource": case "set-executionpolicy": case "set-item": case "set-variable": case "new-alias": case "set-alias": case "set-service": case "stop-service": case "start-service": case "restart-service": case "new-service": case "remove-service": case "set-acl": case "unblock-file": case "set-date": case "add-mppreference": case "set-netfirewallprofile": case "new-netfirewallrule": case "set-location-history":
      return grey(`${n}`);
    case "set-location": case "push-location": case "pop-location": return null;
    case "write-output": case "write-host": case "write-verbose": case "write-warning": case "write-error": case "write-information": case "write-debug": case "write-progress": return approve(n);
    case "clear-host": return approve(n);
    case "get-history": return grey("history may contain secrets");
    case "get-credential": case "get-storedcredential": case "convertfrom-securestring": case "get-secret": case "get-secretinfo": case "unprotect-cmsmessage": return grey(`${n} handles secrets`);
    default:
      if (/^get-/.test(n) || /^(?:test|measure|select|sort|group|format|convertto|convertfrom|compare|out|show|find|resolve|search|read|wait|trace|debug|confirm)-/.test(n)) {
        if (/^(?:out-file|out-printer|out-gridview|show-command|read-host)$/.test(n)) return grey(n);
        // generic read-only verbs: validate any path-looking arguments as metadata
        return worst(classifyPure(n, args, st, opts), readPaths(positionals.filter((w) => hasPathSep(w.text)), st, ctx, "meta"));
      }
      return grey(`${n} is not on the L1 whitelist`);
  }
}

// ---------------------------------------------------------------------------------------------
// cmd.exe builtins
// ---------------------------------------------------------------------------------------------

function classifyCmdBuiltin(n, args, st, opts) {
  const ctx = opts.ctx;
  const pos = args.filter((w) => !/^\/[a-z0-9?:-]+$/i.test(w.text) || w.text.length > 6);
  switch (n) {
    case "dir": case "tree": return readPaths(pos, st, ctx, "meta");
    case "type": case "more": return readPaths(pos, st, ctx, "read");
    case "where": case "ver": case "vol": case "echo": case "title": case "cls": case "rem": case "exit": case "chcp": case "hostname": case "whoami": case "systeminfo": case "tasklist": case "path": case "prompt": case "pause": case "color": case "time": case "date":
      if ((n === "path" || n === "time" || n === "date" || n === "prompt") && pos.length > 0) return grey(`${n} modifies state`);
      return approve(n);
    case "set": case "setx":
      return n === "setx" ? grey("setx persists environment variables") : classifyPure("set", args, st, { ...opts, dialect: "cmd" });
    case "copy": case "xcopy": case "robocopy": case "move": case "ren": case "rename": {
      const dst = pos[pos.length - 1];
      const srcs = pos.slice(0, -1);
      let r = approve(n);
      for (const s of srcs) r = worst(r, checkPathWord(s, n === "move" || n === "ren" || n === "rename" ? "write" : "read", st, ctx));
      if (dst) r = worst(r, checkPathWord(n === "ren" || n === "rename" ? { ...dst, text: ctx.P.join(ctx.P.dirname(srcs[0]?.text || "."), dst.text) } : dst, "write", st, ctx));
      if (n === "robocopy" && args.some((w) => /^\/(?:mir|purge|move|mov)$/i.test(w.text))) r = worst(r, grey("robocopy /mir|/purge deletes files"));
      return r;
    }
    case "mkdir": case "md": return writePaths(pos, st, ctx);
    case "del": case "erase": case "rd": case "rmdir": {
      const recursive = n === "rd" || n === "rmdir" || args.some((w) => /^\/s$/i.test(w.text));
      let r = approve(n);
      for (const w of pos) r = worst(r, checkPathWord(w, recursive || w.glob ? "delete" : "write", st, ctx));
      return r;
    }
    case "attrib": case "icacls": case "takeown": case "cacls": case "mklink": case "subst": case "assoc": case "ftype": case "net": case "netsh": case "wmic": case "bcdedit": case "sc": case "reg": case "schtasks": case "runas": case "start": case "call": case "goto": case "if": case "for": case "pushd": case "popd": case "cd": case "chdir":
      return null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// File mutation commands (posix-style names; pwsh aliases are resolved before this point)
// ---------------------------------------------------------------------------------------------

function baseWritable(st, ctx) {
  if (st.baseUnknown) return false;
  return classifyPathAccess(ctx.P.join(st.base, "__probe__"), "write", ctx, st.base).verdict === "approve";
}

function classifyFileMutation(n, args, st, opts) {
  const ctx = opts.ctx;
  const dialect = opts.dialect;
  const t = args.map((w) => w.text);
  if (["touch", "mkdir", "mkfifo", "truncate"].includes(n)) {
    const { positionals } = splitArgs(args, { dialect, valueFlags: new Set(["-m", "--mode", "-d", "--date", "-r", "--reference", "-t", "-s", "--size"]) });
    return writePaths(positionals, st, ctx);
  }
  if (n === "tee") {
    const { positionals } = splitArgs(args, { dialect });
    return writePaths(positionals, st, ctx);
  }
  if (["cp", "mv", "install", "ditto", "gcp", "gmv"].includes(n)) {
    const { flags, positionals } = splitArgs(args, { dialect, valueFlags: new Set(["-t", "--target-directory", "-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group", "--backup"]) });
    const targetDir = flags.find((f) => f.name === "-t" || f.name === "--target-directory")?.value;
    const dst = targetDir || positionals[positionals.length - 1];
    const srcs = targetDir ? positionals : positionals.slice(0, -1);
    let r = approve(n);
    for (const s of srcs) {
      const pr = checkPathWord(s, n === "mv" || n === "gmv" ? "write" : "read", st, ctx);
      if (pr.verdict === "deny") return pr;
      r = worst(r, pr);
      if (n === "cp" && pr.verdict === "approve") {
        // Copying a host credential anywhere is a deny (read); copying workspace secrets is grey.
      }
    }
    if (dst) r = worst(r, checkPathWord(dst, "write", st, ctx));
    if ((n === "mv" || n === "gmv") && dst) {
      // mv over an existing protected file is covered by the write check above
    }
    return r;
  }
  if (n === "ln") {
    const { positionals } = splitArgs(args, { dialect, valueFlags: new Set(["-t", "--target-directory", "-S", "--suffix"]) });
    if (positionals.length === 0) return grey("ln");
    const link = positionals.length >= 2 ? positionals[positionals.length - 1] : { ...positionals[0], text: ctx.P.basename(positionals[0].text) };
    let r = checkPathWord(link, "write", st, ctx);
    for (const tgt of positionals.slice(0, positionals.length >= 2 ? -1 : undefined)) {
      const pr = checkPathWord(tgt, "meta", st, ctx);
      if (pr.verdict !== "approve") r = worst(r, grey(`symlink target is sensitive (${tgt.text})`));
      const abs = resolvePath(expandHomeAndEnv(tgt.text, ctx), ctx, st.base);
      if (isHostCredential(ctx, abs)) return deny(`symlink into a host credential store (${tgt.text})`);
    }
    return r;
  }
  if (["rm", "unlink", "rmdir", "shred", "srm", "trash", "trash-put", "gio"].includes(n)) {
    if (n === "gio" && t[0] !== "trash") return null;
    const { flags, positionals } = splitArgs(args, { dialect });
    if (positionals.length === 0) return grey(`${n} without targets`);
    const letters = shortLetters(flags);
    const recursive = letters.has("r") || letters.has("R") || hasFlag(flags, "--recursive", "--dir") || n === "rmdir";
    let r = approve(n);
    // Removing individual files inside the workspace is ordinary editing; recursive deletes need L2 unless regenerable.
    for (const w of positionals) r = worst(r, checkPathWord(w, recursive || n === "shred" || n === "srm" ? "delete" : (w.glob ? "delete" : "write"), st, ctx));
    return r;
  }
  if (["chmod", "chown", "chgrp", "chflags", "setfacl", "xattr"].includes(n)) {
    if (n === "xattr" && !t.some((x) => /^-[wdc]/.test(x))) return readPaths(args.filter((w) => !w.text.startsWith("-")), st, ctx, "meta");
    if (n === "chmod" && /^(?:\+x|u\+x|a\+x|ug\+x|755|0755|644|0644|\+r|u\+rw|u\+w)$/.test(t.find((x) => !x.startsWith("-")) || "") && !t.includes("-R") && !t.includes("--recursive")) {
      const files = args.filter((w) => !w.text.startsWith("-")).slice(1);
      return writePaths(files, st, ctx);
    }
    return grey(`${n} changes permissions/ownership`);
  }
  if (["tar", "bsdtar", "gtar"].includes(n)) {
    const mode = t[0] || "";
    const isList = /^-?[a-zA-Z]*t/.test(mode) || t.includes("--list") || t.includes("-t");
    if (isList) return readPaths(args.filter((w, k) => k > 0 && !w.text.startsWith("-")), st, ctx, "read");
    const cIdx = t.findIndex((x) => x === "-C" || x === "--directory");
    const dir = cIdx >= 0 ? args[cIdx + 1] : null;
    if (t.some((x) => /--to-command|--use-compress-program|-I|--checkpoint-action|--rsh-command|--info-script|--new-volume-script/.test(x))) return grey("tar runs external programs");
    if (/^-?[a-zA-Z]*x/.test(mode) || t.includes("--extract") || t.includes("-x")) {
      if (t.some((x) => x === "-P" || x === "--absolute-names")) return grey("tar --absolute-names");
      if (dir) return writePaths([dir], st, ctx);
      return baseWritable(st, ctx) ? approve("tar extract into workspace") : grey("tar extract outside workspace");
    }
    if (/^-?[a-zA-Z]*c/.test(mode) || t.includes("--create") || t.includes("-c")) {
      const fIdx = t.findIndex((x) => /^-?[a-zA-Z]*f$/.test(x) || x === "--file");
      const outIdx = fIdx >= 0 ? fIdx + 1 : -1;
      const out = outIdx >= 0 ? args[outIdx] : null;
      let r = approve("tar create");
      if (out) r = worst(r, checkPathWord(out, "write", st, ctx));
      const sources = args.filter((w, k) => k > 0 && k !== outIdx && !w.text.startsWith("-") && k !== cIdx + 1);
      const sr = readPaths(sources, st, ctx, "read");
      return sr.verdict === "deny" ? sr : worst(r, sr);
    }
    return grey("tar");
  }
  if (["unzip", "zip", "gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz", "zstd", "unzstd", "7z", "7za", "lz4", "brotli"].includes(n)) {
    if ((n === "unzip" && (t.includes("-l") || t.includes("-Z") || t.includes("-t") || t.includes("-v"))) || ((n === "7z" || n === "7za") && /^[lt]$/.test(t[0] || ""))) {
      return readPaths(args.filter((w) => !w.text.startsWith("-") && !/^[lt]$/.test(w.text)), st, ctx, "read");
    }
    if (n === "zip" || ((n === "7z" || n === "7za") && /^a$/.test(t[0] || ""))) {
      const pos = args.filter((w) => !w.text.startsWith("-") && !(n !== "zip" && w.text === "a"));
      let r = pos[0] ? checkPathWord(pos[0], "write", st, ctx) : grey(`${n} without archive`);
      const sr = readPaths(pos.slice(1), st, ctx, "read");
      return sr.verdict === "deny" ? sr : worst(r, sr);
    }
    if (["gzip", "bzip2", "xz", "zstd", "lz4", "brotli"].includes(n) && !t.includes("-d") && !t.includes("--decompress")) {
      const pos = args.filter((w) => !w.text.startsWith("-"));
      const sr = readPaths(pos, st, ctx, "read");
      if (sr.verdict === "deny") return sr;
      return t.includes("-c") || t.includes("--stdout") ? sr : worst(sr, writePaths(pos, st, ctx));
    }
    const dIdx = n === "unzip" ? t.indexOf("-d") : -1;
    if (dIdx >= 0) return writePaths([args[dIdx + 1]].filter(Boolean), st, ctx);
    if ((n === "7z" || n === "7za") && t.some((x) => /^-o./.test(x))) {
      const o = t.find((x) => /^-o./.test(x)).slice(2);
      return checkPathWord({ text: o, raw: o, quoted: false, glob: false, expansions: [], subs: [], scriptblock: null, hasSub: false }, "write", st, ctx);
    }
    return baseWritable(st, ctx) ? approve(`${n} in workspace`) : grey(`${n} outside workspace`);
  }
  if (n === "patch") {
    if (t.some((x) => x === "-d" || x === "--directory" || x.startsWith("-o") || x === "--output")) return grey("patch with alternate directory/output");
    return baseWritable(st, ctx) ? approve("patch in workspace") : grey("patch outside workspace");
  }
  if (n === "dd") {
    const of = t.find((x) => x.startsWith("of="));
    const iff = t.find((x) => x.startsWith("if="));
    let r = approve("dd");
    if (iff) r = worst(r, checkPathWord({ text: iff.slice(3), raw: iff.slice(3), quoted: false, glob: false, expansions: [], subs: [], scriptblock: null, hasSub: false }, "read", st, ctx));
    if (of) r = worst(r, checkPathWord({ text: of.slice(3), raw: of.slice(3), quoted: false, glob: false, expansions: [], subs: [], scriptblock: null, hasSub: false }, "write", st, ctx));
    return r;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------------------------

function isLocalUrl(u) {
  return /^(?:https?:\/\/)?(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)/i.test(u);
}

function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return null; }
}

// curl options that are harmless for a local GET: boolean short letters, and value options (output ones are checked).
const CURL_BOOL_SHORT = new Set(["s", "S", "f", "L", "i", "I", "v", "k", "g", "N", "4", "6", "#", "q", "R", "Z"]);
const CURL_VALUE_SHORT = new Set(["o", "m", "w", "A", "r", "X", "Y", "y", "z", "C"]);
const CURL_BOOL_LONG = new Set([
  "--silent", "--show-error", "--fail", "--fail-with-body", "--location", "--include", "--head", "--verbose", "--insecure",
  "--compressed", "--globoff", "--no-buffer", "--http1.0", "--http1.1", "--http2", "--http2-prior-knowledge", "--http3",
  "--ipv4", "--ipv6", "--no-progress-meter", "--progress-bar", "--remote-name", "--remote-name-all", "--remote-time",
  "--create-dirs", "--no-keepalive", "--tcp-nodelay", "--raw", "--get", "--location-trusted", "--fail-early", "--parallel",
]);
const CURL_VALUE_LONG = new Set([
  "--output", "--max-time", "--connect-timeout", "--retry", "--retry-delay", "--retry-max-time", "--write-out", "--user-agent",
  "--range", "--request", "--speed-limit", "--speed-time", "--limit-rate", "--max-filesize", "--max-redirs", "--output-dir",
  "--time-cond", "--continue-at", "--keepalive-time", "--expect100-timeout", "--parallel-max",
]);

/**
 * curl: a strict option allowlist (short-option clusters like `-sSL`, glued values like `-o.git/x` or `-XPOST`) so that
 * uploads, config files, proxies, cookie jars, unix sockets and arbitrary hosts never ride along a "localhost GET".
 */
function classifyCurl(args, st, opts) {
  const ctx = opts.ctx;
  const outputs = [];
  const urls = [];
  let method = "GET";
  let remoteName = false;
  const reads = [];
  const onValue = (opt, value) => {
    if (opt === "o" || opt === "--output") outputs.push(value);
    else if ((opt === "w" || opt === "--write-out") && String(value?.text || "").startsWith("@")) reads.push({ ...value, text: value.text.slice(1), raw: value.text.slice(1) });
    else if (opt === "--output-dir") outputs.push({ ...value, text: ctx.P.join(value.text, "__curl_out__") });
    else if (opt === "X" || opt === "--request") method = String(value?.text || "").toUpperCase();
  };
  for (let k = 0; k < args.length; k += 1) {
    const w = args[k];
    const x = w.text;
    if (x === "--") { for (const u of args.slice(k + 1)) urls.push(u.text); break; }
    if (x.startsWith("--")) {
      const eq = x.indexOf("=");
      const name = eq > 0 ? x.slice(0, eq) : x;
      if (CURL_BOOL_LONG.has(name) && eq < 0) { if (name.startsWith("--remote-name")) remoteName = true; continue; }
      if (CURL_VALUE_LONG.has(name)) {
        const value = eq > 0 ? { ...w, text: x.slice(eq + 1), raw: x.slice(eq + 1) } : args[k + 1];
        if (!value) return grey(`curl ${name} without value`);
        if (eq < 0) k += 1;
        onValue(name, value);
        continue;
      }
      return grey(`curl ${name} is not on the L1 option list`);
    }
    if (x.startsWith("-") && x.length > 1) {
      for (let c = 1; c < x.length; c += 1) {
        const letter = x[c];
        if (CURL_BOOL_SHORT.has(letter)) { if (letter === "O") remoteName = true; continue; }
        if (letter === "O") { remoteName = true; continue; }
        if (CURL_VALUE_SHORT.has(letter)) {
          const glued = x.slice(c + 1);
          const value = glued ? { ...w, text: glued, raw: glued } : args[k + 1];
          if (!value) return grey(`curl -${letter} without value`);
          if (!glued) k += 1;
          onValue(letter, value);
          break;
        }
        return grey(`curl -${letter} is not on the L1 option list (data, headers, config, proxy or credentials)`);
      }
      continue;
    }
    urls.push(x);
  }
  if (!["GET", "HEAD"].includes(method)) return grey(`curl ${method} request`);
  // Every URL (curl accepts host names without a scheme) must point at the local machine.
  let r = urls.length > 0 && urls.every(isLocalUrl) ? approve("curl GET to localhost") : grey("curl network request");
  for (const o of outputs) r = worst(r, o.text === "-" ? approve("stdout") : checkPathWord(o, "write", st, ctx));
  for (const f of reads) { const pr = checkPathWord(f, "read", st, ctx); if (pr.verdict === "deny") return pr; r = worst(r, pr); }
  if (remoteName && !baseWritable(st, ctx)) r = worst(r, grey("curl -O writes outside workspace"));
  return r;
}

function classifyNetwork(n, args, st, opts) {
  const ctx = opts.ctx;
  const t = args.map((w) => w.text);
  if (["ping", "ping6", "nslookup", "dig", "host", "traceroute", "tracepath", "mtr", "whois", "test-netconnection"].includes(n)) return approve(n);
  if (["ssh", "scp", "sftp", "rsync", "ftp", "telnet", "nc", "ncat", "netcat", "socat"].includes(n)) {
    if (n === "rsync") {
      const pos = args.filter((w) => !w.text.startsWith("-"));
      if (pos.length >= 2 && pos.every((w) => !/^[^/\\]*:/.test(w.text) || /^[a-z]:[\\/]/i.test(w.text))) {
        let r = approve("local rsync");
        for (const s of pos.slice(0, -1)) r = worst(r, checkPathWord(s, "read", st, ctx));
        r = worst(r, checkPathWord(pos[pos.length - 1], "write", st, ctx));
        if (t.includes("--delete") || t.some((x) => x.startsWith("--delete"))) r = worst(r, grey("rsync --delete"));
        return r;
      }
    }
    return grey(`${n} connects to a remote host`);
  }
  // HTTP clients: only plain GETs to localhost are L1; everything else is grey (possible exfiltration/download).
  // Non-HTTP URL schemes (file://, ftp://, dict://, ...) read local files or talk other protocols.
  for (const w of args) {
    if (/^file:/i.test(w.text)) {
      const p = w.text.replace(/^file:(?:\/\/(?:localhost)?)?/i, "");
      const pr = checkPathWord({ ...w, text: decodeURIComponentSafe(p) || p, raw: p }, "read", st, ctx);
      return pr.verdict === "deny" ? pr : grey(`${n} reads a local file URL (${w.text})`);
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w.text) && !/^https?:\/\//i.test(w.text)) return grey(`${n} non-HTTP URL (${w.text})`);
  }
  if (n === "curl") return classifyCurl(args, st, opts);
  // wget short-option clusters with a glued value (`-qO/path`, `-P.git/hooks`) write files the loop below cannot see.
  if (n === "wget" && args.some((w) => /^-[a-zA-Z]*[oOPai]./.test(w.text) && !w.text.startsWith("--") && !/^-[a-zA-Z]*O-$/.test(w.text))) return grey("wget option with a glued file value");
  const uploadFlags = /^(?:-d|--data(?:-\w+)?|-F|--form(?:-string)?|-T|--upload-file|-X|--request|--json|-u|--user|--post-data|--post-file|--body-data|--body-file|--method|-Method|-Body|-InFile|-Form|--header|-H|-Headers|-b|--cookie|-K|--config)$/i;
  if (t.some((x) => uploadFlags.test(x.split("=")[0]))) return grey(`${n} sends data or headers`);
  const urls = t.filter((x) => /^(?:https?:\/\/|localhost|127\.|\[::1\])/i.test(x));
  let r = urls.length > 0 && urls.every(isLocalUrl) ? approve(`${n} GET to localhost`) : grey(`${n} network request`);
  for (let k = 0; k < t.length; k += 1) {
    const f = t[k];
    const isCurl = n === "curl";
    if (/^(?:-o|--output|--output-document|-outfile|-P|--directory-prefix)$/i.test(f) || (!isCurl && f === "-O")) {
      if (args[k + 1]) r = worst(r, checkPathWord(args[k + 1], "write", st, ctx));
    } else if (isCurl && (f === "-O" || f === "--remote-name" || f === "--remote-name-all")) {
      if (!baseWritable(st, ctx)) r = worst(r, grey("curl -O writes outside workspace"));
    }
  }
  return r;
}

// ---------------------------------------------------------------------------------------------
// Containers, clusters, forges, clouds (read-only subsets only)
// ---------------------------------------------------------------------------------------------

function classifyInfra(n, args, st, opts) {
  const t = args.map((w) => w.text);
  const pos = t.filter((x) => !x.startsWith("-"));
  const sub = (pos[0] || "").toLowerCase();
  if (n === "docker" || n === "podman" || n === "nerdctl") {
    if (["ps", "images", "image", "logs", "inspect", "version", "info", "stats", "top", "port", "diff", "history", "events", "search", "manifest", "context", "buildx", "build", "system", "volume", "network", "container"].includes(sub)) {
      const action = (pos[1] || "").toLowerCase();
      if (["image", "volume", "network", "container", "context", "system", "buildx", "manifest"].includes(sub)) {
        return /^(?:ls|list|inspect|df|info|history|show|du|version|bake)?$/.test(action) && !(sub === "buildx" && /^(?:create|rm|prune|use)$/.test(action)) ? approve(`${n} ${sub} ${action}`.trim()) : grey(`${n} ${sub} ${action}`);
      }
      if (sub === "build" && t.some((x) => x === "--push" || x.startsWith("--output") || x === "-o")) return grey(`${n} build --push/--output`);
      if (sub === "build") {
        // Secrets and the SSH agent are handed to the build; a context, Dockerfile or named context outside the
        // workspace sends those files into the image.
        if (t.some((x) => /^--(?:secret|ssh)(?:=|$)/.test(x))) return grey(`${n} build passes secrets or the SSH agent`);
        const refs = refsVerdict(args.slice(t.indexOf("build") + 1), st, opts.ctx, `${n} build`);
        if (refs) return refs;
      }
      return approve(`${n} ${sub}`);
    }
    if (sub === "compose" || n === "docker-compose") {
      const action = (n === "docker-compose" ? sub : pos[1] || "").toLowerCase();
      return /^(?:ps|logs|config|ls|images|top|version|port|events|build)$/.test(action) ? approve(`compose ${action}`) : grey(`compose ${action}`);
    }
    return grey(`${n} ${sub}`);
  }
  if (n === "docker-compose") {
    return /^(?:ps|logs|config|ls|images|top|version|port|events|build)$/.test(sub) ? approve(`docker-compose ${sub}`) : grey(`docker-compose ${sub}`);
  }
  if (n === "kubectl" || n === "oc" || n === "k") {
    if (["get", "describe", "logs", "version", "top", "explain", "api-resources", "api-versions", "cluster-info", "events", "auth", "diff", "wait"].includes(sub)) {
      if (sub === "auth" && pos[1] !== "can-i" && pos[1] !== "whoami") return grey("kubectl auth");
      if (sub === "get" && /secrets?/.test(pos.slice(1).join(" "))) return grey("kubectl get secrets");
      return approve(`kubectl ${sub}`);
    }
    if (sub === "config") return /^(?:get-contexts|current-context|get-clusters|get-users)$/.test(pos[1] || "") || (pos[1] === "view" && !t.includes("--raw")) ? approve(`kubectl config ${pos[1]}`) : grey(`kubectl config ${pos[1] || ""}`);
    return grey(`kubectl ${sub}`);
  }
  if (n === "helm") return /^(?:list|ls|status|history|template|lint|show|inspect|get|search|version|env|dependency|dep)$/.test(sub) ? approve(`helm ${sub}`) : grey(`helm ${sub}`);
  if (n === "gh") {
    const action = (pos[1] || "").toLowerCase();
    if (["pr", "issue", "run", "release", "workflow", "repo", "gist", "label", "cache", "ruleset", "variable", "project", "search", "browse", "status", "codespace", "attestation"].includes(sub)) {
      if (sub === "status") return approve("gh status");
      if (sub === "search") return approve("gh search");
      if (/^(?:view|list|ls|status|diff|checks|watch|download)$/.test(action)) {
        if (action === "download") {
          const dirIdx = t.findIndex((x) => x === "-D" || x === "--dir");
          return dirIdx >= 0 ? writePaths([args[dirIdx + 1]].filter(Boolean), st, opts.ctx) : approve(`gh ${sub} download`);
        }
        if (sub === "repo" && action === "view") return approve("gh repo view");
        if (sub === "codespace" || sub === "variable" || sub === "browse") return grey(`gh ${sub} ${action}`);
        return approve(`gh ${sub} ${action}`);
      }
      if (sub === "pr" && action === "checkout") return approve("gh pr checkout");
      if (sub === "repo" && action === "clone") return approve("gh repo clone");
      return grey(`gh ${sub} ${action}`);
    }
    if (sub === "auth") return pos[1] === "status" && !t.includes("--show-token") && !t.includes("-t") ? approve("gh auth status") : grey(`gh auth ${pos[1] || ""}`);
    if (sub === "api") {
      if (t.some((x) => /^(?:-X|--method|-f|-F|--field|--raw-field|--input)$/.test(x.split("=")[0]))) return grey("gh api write");
      if (/graphql/.test(pos[1] || "")) return grey("gh api graphql");
      return approve("gh api GET");
    }
    if (sub === "--version" || sub === "version" || sub === "help") return approve("gh version");
    return grey(`gh ${sub}`);
  }
  if (n === "glab") return /^(?:mr|issue|ci|repo|release)$/.test(sub) && /^(?:view|list|status|diff|trace|lint)$/.test(pos[1] || "") ? approve(`glab ${sub} ${pos[1]}`) : grey(`glab ${sub}`);
  return null;
}

function classifyCloudCli(n, args, st, opts) {
  const t = args.map((w) => w.text);
  if (n === "ssh-keygen") return t.includes("-l") || t.includes("-F") ? approve("ssh-keygen fingerprint/lookup") : grey("ssh-keygen");
  if (n === "terraform" || n === "tofu") return /^(?:fmt|validate|version|providers|graph)$/.test(t[0] || "") ? approve(`${n} ${t[0]}`) : grey(`${n} ${t[0] || ""}`);
  return grey(`${n} touches cloud accounts or secret stores`);
}
