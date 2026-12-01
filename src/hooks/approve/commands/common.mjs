// Shared vocabulary and helpers for the shell-command classifier: verdict constructors, command-name sets used by
// several areas, environment-variable verdicts, argument splitting, glob/credential matching, catastrophic delete
// targets and checkPathWord, the path check every handler routes path arguments through. A path checkPathWord
// cannot prove safe is grey (or deny), never approve. outsideRef/refsVerdict flag free-text arguments that name
// a path outside the workspace.

import { expandHomeAndEnv, realpathMaybe, classifyPathAccess, resolvePath, isHostCredential, isInWorkspace } from "../paths.mjs";

// The dispatcher in ../commands.mjs registers its entry points here, so handlers that classify a nested command
// (find -exec, $(...) substitutions, PowerShell script blocks) can call back into it without an import cycle.
const dispatcher = { classifyCommand: null, classifyStatement: null };
export function registerDispatcher(fns) {
  Object.assign(dispatcher, fns);
}
export const nestedClassifyCommand = (...args) => dispatcher.classifyCommand(...args);
export const nestedClassifyStatement = (...args) => dispatcher.classifyStatement(...args);

const RANK = { approve: 0, grey: 1, deny: 2 };

export function worst(a, b) {
  if (!a) return b;
  if (!b) return a;
  return RANK[b.verdict] > RANK[a.verdict] ? b : a;
}

export const approve = (reason) => ({ verdict: "approve", reason, layer: "L1" });
export const grey = (reason) => ({ verdict: "grey", reason, layer: "L2" });
export const deny = (reason) => ({ verdict: "deny", reason, layer: "L0" });

export const PRIV_ESC = new Set(["sudo", "su", "doas", "pkexec", "runas", "gsudo", "sudo.exe", "runas.exe"]);
export const SHELLS_POSIX = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash", "busybox"]);
export const SHELLS_PWSH = new Set(["pwsh", "powershell", "powershell_ise"]);
export const INTERPRETERS = new Set([
  ...SHELLS_POSIX, ...SHELLS_PWSH, "cmd", "python", "python3", "py", "node", "deno", "bun", "perl", "ruby", "php",
  "iex", "invoke-expression", "osascript", "lua",
]);
export const NET_FETCH = new Set([
  "curl", "wget", "invoke-webrequest", "iwr", "invoke-restmethod", "irm", "http", "https", "xh", "aria2c", "fetch",
  "certutil", "bitsadmin", "start-bitstransfer",
]);
export const NET_CAPABLE = new Set([...NET_FETCH, "nc", "ncat", "netcat", "telnet", "socat", "ssh", "scp", "sftp", "rsync", "ftp", "test-netconnection"]);
export const DB_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "sqlcmd", "mongosh", "mongo", "redis-cli", "clickhouse-client", "cqlsh"]);

export const SSRF_RE = /(?:^|[^a-z0-9.])(?:169\.254\.169\.254|169\.254\.170\.2|fd00:ec2::254|100\.100\.100\.200|metadata\.google\.internal|metadata\.goog)(?:[:/\]]|$)/i;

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
export function envNameVerdict(name, value, st, ctx) {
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
export const SECRETISH_NAME_RE = /TOKEN|SECRET|PASSW|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|AUTH|SESSION|COOKIE/i;

const SYSTEM_DIRS_POSIX = [
  "/", "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/libx32", "/opt", "/proc", "/root", "/sbin", "/srv",
  "/sys", "/usr", "/var", "/home", "/Users", "/System", "/Library", "/Applications", "/private", "/private/etc", "/private/var", "/Volumes", "/mnt", "/media",
];
const SYSTEM_DIRS_WIN = ["\\windows", "\\program files", "\\program files (x86)", "\\programdata", "\\users", "\\windows\\system32"];

// Commands whose positional arguments are read paths. Value = number of leading positionals that are NOT paths.
export const READ_COMMANDS = new Map([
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
export const META_COMMANDS = new Set([
  "ls", "ll", "la", "lsd", "eza", "exa", "dir", "vdir", "tree", "file", "stat", "du", "df", "realpath", "readlink",
  "basename", "dirname", "pathchk", "test-path", "resolve-path", "split-path", "join-path", "get-item", "gi",
  "get-childitem", "gci", "get-itemproperty", "gp", "get-itempropertyvalue", "gpv", "get-acl", "mdls", "getfattr",
  "lsattr", "namei", "dust", "ncdu", "erd", "broot", "mdfind",
]);

export function lowerHead(text) {
  let h = String(text);
  const slash = Math.max(h.lastIndexOf("/"), h.lastIndexOf("\\"));
  const base = slash >= 0 ? h.slice(slash + 1) : h;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/i, "");
}

export function hasPathSep(text) {
  return /[\\/]/.test(text);
}

export function wordIsDynamic(w) {
  return w.hasSub || w.expansions.length > 0;
}

const RESOLVABLE_VARS = new Set(["home", "env:userprofile", "env:home", "userprofile", "homepath", "env:temp", "env:tmp", "temp", "tmp", "tmpdir", "env:appdata", "appdata", "env:localappdata", "localappdata"]);

export function homeOnlyExpansion(w, ctx) {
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
export function checkPathWord(word, access, st, ctx) {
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

export function isAncestorOrSame(ctx, dir, target) {
  const a = ctx.caseInsensitive ? dir.toLowerCase() : dir;
  const b = ctx.caseInsensitive ? target.toLowerCase() : target;
  const rel = ctx.P.relative(a, b);
  return rel === "" || (!rel.startsWith("..") && !ctx.P.isAbsolute(rel));
}

function isInsideHomeTree(ctx, abs) {
  const rel = ctx.P.relative(ctx.caseInsensitive ? ctx.home.toLowerCase() : ctx.home, ctx.caseInsensitive ? abs.toLowerCase() : abs);
  return rel === "" || (!rel.startsWith("..") && !ctx.P.isAbsolute(rel));
}

export function isAbsoluteLike(text, ctx) {
  return /^(?:[a-z]:[\\/]|[\\/]|~|\$home|\$env:userprofile|%userprofile%)/i.test(text);
}

export function isFlag(text, dialect) {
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
export function splitArgs(words, { valueFlags = new Set(), dialect = "posix", attachedValue = true } = {}) {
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

export function hasFlag(flags, ...names) {
  const set = new Set(names.map((n) => n.toLowerCase()));
  return flags.some((f) => set.has(f.name));
}

/** Combined short flags like `-rf` → set of letters. */
export function shortLetters(flags) {
  const letters = new Set();
  for (const f of flags) {
    if (/^-[a-z]+$/i.test(f.name) && !f.name.startsWith("--")) for (const c of f.name.slice(1)) letters.add(c);
  }
  return letters;
}

export function isCatastrophicTarget(word, st, ctx) {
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

/** Remove leading env assignments and transparent wrappers; report what was removed. */
export function stripPrefixes(words, dialect) {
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

export function classifySubs(words, opts, st) {
  let r = null;
  for (const w of words) {
    if (!w || !w.subs) continue;
    for (const sub of w.subs) {
      const inner = nestedClassifyCommand(sub.src, { ...opts, dialect: sub.dialect, depth: (opts.depth || 0) + 1, base: st.base, baseUnknown: st.baseUnknown });
      r = worst(r, inner);
      if (inner.verdict === "deny") return inner;
    }
    if (w.methodCall) r = worst(r, grey("method invocation in expression"));
  }
  return r;
}

export function readPaths(words, st, ctx, access = "read") {
  let r = approve("read-only command");
  for (const w of words) {
    const pr = checkPathWord(w, access, st, ctx);
    if (pr.verdict === "deny") return pr;
    r = worst(r, pr);
  }
  return r;
}

export function writePaths(words, st, ctx, access = "write") {
  let r = approve("workspace write");
  for (const w of words) {
    const pr = checkPathWord(w, access, st, ctx);
    if (pr.verdict === "deny") return pr;
    r = worst(r, pr);
  }
  return r;
}

export function isVersionOrHelp(args, name = "") {
  if (args.length !== 1) return false;
  const t = args[0].text;
  // Shells and some interpreters treat -v / -h as "verbose" / an option and then read commands from stdin.
  if (SHELLS_POSIX.has(name)) return t === "--version" || t === "--help";
  if (SHELLS_PWSH.has(name)) return /^(?:--version|-version|-help|-\?|\/\?)$/i.test(t);
  if (name === "cmd") return t === "/?";
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(name) || name === "py" || name === "ruby" || name === "irb") return /^(?:--version|-V|--help|-h)$/.test(t);
  return /^(?:--version|-version|-v|-V|version|--help|-help|-h|help|\/\?|-\?)$/.test(t);
}

export function changeDirectory(target, st, ctx) {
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
export function outsideRef(text, st, ctx) {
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
export function refsVerdict(words, st, ctx, label) {
  for (const w of words) {
    const hit = outsideRef(w.text, st, ctx);
    if (hit !== null) return grey(`${label}: argument refers to a path outside the workspace (${hit})`);
  }
  return null;
}

export const PLAIN_WORD = (text) => ({ text, raw: text, quoted: false, glob: false, expansions: [], subs: [], scriptblock: null, hasSub: false });
