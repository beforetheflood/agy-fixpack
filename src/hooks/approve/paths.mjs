// Cross-platform path normalization and access classification for the agy-fixpack PreToolUse gate.
// Zero dependencies. All functions accept an explicit `ctx` so Windows/macOS rules can be exercised on any host.

import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

/**
 * @typedef {object} PathCtx
 * @property {"linux"|"darwin"|"win32"|string} platform
 * @property {string} home
 * @property {string} cwd            Agent working directory (payload.cwd)
 * @property {string[]} workspaceRoots
 * @property {string[]} tempRoots
 * @property {string} [conversationId]
 * @property {Record<string,string|undefined>} env
 */

export function makePathCtx({ platform = process.platform, home = homedir(), cwd, workspaceRoots = [], env = process.env, conversationId = "", artifactDir = "" } = {}) {
  const P = platform === "win32" ? path.win32 : path.posix;
  const roots = workspaceRoots.filter((r) => typeof r === "string" && r).map((r) => P.resolve(r));
  const effectiveCwd = cwd && typeof cwd === "string" ? P.resolve(cwd) : roots[0] || P.resolve(".");
  if (roots.length === 0) roots.push(effectiveCwd);
  const temps = new Set();
  if (platform === "win32") {
    for (const k of ["TEMP", "TMP"]) if (env[k]) temps.add(P.resolve(env[k]));
    temps.add(P.join(home, "AppData", "Local", "Temp"));
  } else {
    temps.add("/tmp");
    temps.add("/var/tmp");
    if (platform === "darwin") {
      temps.add("/private/tmp");
      temps.add("/private/var/folders");
      temps.add("/var/folders");
    }
    if (env.TMPDIR) temps.add(P.resolve(env.TMPDIR));
  }
  if (platform === process.platform) {
    try { temps.add(P.resolve(tmpdir())); } catch {}
  }
  return {
    platform,
    P,
    home: P.resolve(home),
    cwd: effectiveCwd,
    workspaceRoots: roots,
    tempRoots: [...temps],
    conversationId: String(conversationId || ""),
    artifactRoots: ownConversationRoots(P, P.resolve(home), String(conversationId || ""), artifactDir),
    env,
    caseInsensitive: platform === "win32" || platform === "darwin",
  };
}

function ownConversationRoots(P, home, conversationId, artifactDir) {
  const roots = [];
  if (artifactDir) roots.push(P.resolve(artifactDir));
  if (conversationId && /^[A-Za-z0-9-]{8,}$/.test(conversationId)) {
    for (const product of ["antigravity-cli", "antigravity", "antigravity-ide"]) {
      roots.push(P.join(home, ".gemini", product, "brain", conversationId));
    }
  }
  return roots;
}

function norm(ctx, p) {
  return ctx.caseInsensitive ? p.toLowerCase() : p;
}

export function realpathMaybe(ctx, p) {
  // Only touch the real filesystem when the ctx platform matches the host platform.
  if (ctx.platform !== process.platform) return null;
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p);
  } catch {
    return null;
  }
}

/** Expand `~`, `$HOME`, `${HOME}`, `$env:USERPROFILE`, `%USERPROFILE%` and similar home/env prefixes. */
export function expandHomeAndEnv(raw, ctx) {
  let s = String(raw);
  const { P } = ctx;
  // PowerShell's braced variable form `${env:NAME}` is the same variable as `$env:NAME`.
  s = s.replace(/^\$\{(env:[A-Za-z_][A-Za-z0-9_]*)\}(?=$|[\\/])/i, (_m, v) => "$" + v);
  if (s === "~") return ctx.home;
  if (s.startsWith("~/") || s.startsWith("~\\")) return P.join(ctx.home, s.slice(2));
  const homeVars = [
    /^\$HOME(?=$|[\\/])/,
    /^\$\{HOME\}(?=$|[\\/])/,
    /^\$env:(?:USERPROFILE|HOME)(?=$|[\\/])/i,
    /^%(?:USERPROFILE|HOMEPATH)%(?=$|[\\/])/i,
  ];
  for (const re of homeVars) {
    if (re.test(s)) return ctx.home + s.replace(re, "");
  }
  const tempVars = [/^\$env:(?:TEMP|TMP)(?=$|[\\/])/i, /^%(?:TEMP|TMP)%(?=$|[\\/])/i, /^\$TMPDIR(?=$|[\\/])/];
  for (const re of tempVars) {
    if (re.test(s)) return (ctx.tempRoots[0] || "/tmp") + s.replace(re, "");
  }
  const appData = [/^\$env:APPDATA(?=$|[\\/])/i, /^%APPDATA%(?=$|[\\/])/i];
  for (const re of appData) {
    if (re.test(s)) return P.join(ctx.home, "AppData", "Roaming") + s.replace(re, "");
  }
  const localAppData = [/^\$env:LOCALAPPDATA(?=$|[\\/])/i, /^%LOCALAPPDATA%(?=$|[\\/])/i];
  for (const re of localAppData) {
    if (re.test(s)) return P.join(ctx.home, "AppData", "Local") + s.replace(re, "");
  }
  return s;
}

/** True for Windows UNC/device/NT-object paths, which must never be auto-approved. */
export function isUncOrDevicePath(raw) {
  const s = String(raw);
  return /^(?:\\\\|\/\/)[^\\/]/.test(s) || /^\\\\[?.]\\/.test(s) || /^\\\?\?\\/.test(s);
}

// A segment made only of dots/spaces other than `.` / `..` (e.g. `...`, `.. `, `. .`) has no safe normalisation.
const AMBIGUOUS_WIN_SEGMENT_RE = /^(?!\.{1,2}$)[. ]+$/;

function winSegments(p) {
  const prefix = /^(?:[A-Za-z]:)?/.exec(p)[0];
  return { prefix, segs: p.slice(prefix.length).split("\\") };
}

/** True when a Windows path has a segment that Win32 normalisation could reinterpret (callers fail closed). */
export function isAmbiguousWinPath(ctx, raw) {
  if (ctx.platform !== "win32") return false;
  const s = expandHomeAndEnv(String(raw), ctx).replace(/\//g, "\\");
  return winSegments(s).segs.some((seg) => AMBIGUOUS_WIN_SEGMENT_RE.test(seg.replace(/:.*$/, "")));
}

function stripWinTrailing(ctx, p) {
  if (ctx.platform !== "win32") return p;
  // NTFS alternate data streams (`x::$DATA`, `x:stream`, `dir::$INDEX_ALLOCATION`) address the base file/directory,
  // and Win32 ignores trailing dots/spaces in every segment (`.env.` == `.env`, `workflows.\` == `workflows\`),
  // except for the relative segments `.` and `..`.
  const { prefix, segs } = winSegments(p);
  const out = segs.map((seg) => {
    const base = seg.replace(/:.*$/, "");
    if (/^[. ]+$/.test(base)) return base;
    return base.replace(/[. ]+$/, "");
  });
  return prefix + out.join("\\");
}

/**
 * Resolve a raw path argument to an absolute, symlink-resolved (when possible) path.
 * Non-existent tails are re-appended to the resolved existing ancestor so `ln -s ~/.ssh x; cat x/id_rsa` is caught.
 */
export function resolvePath(raw, ctx, baseDir = ctx.cwd, depth = 0) {
  const { P } = ctx;
  let s = expandHomeAndEnv(String(raw), ctx);
  if (ctx.platform === "win32") s = s.replace(/\//g, "\\");
  s = stripWinTrailing(ctx, s);
  const abs = P.resolve(baseDir, s);
  const direct = realpathMaybe(ctx, abs);
  if (direct) return direct;
  if (ctx.platform !== process.platform) return abs;
  const tail = [];
  let cursor = abs;
  for (;;) {
    if (depth < 8) {
      try {
        const st = lstatSync(cursor);
        if (st.isSymbolicLink()) {
          const target = P.resolve(P.dirname(cursor), readlinkSync(cursor));
          const resolved = resolvePath(target, ctx, P.dirname(cursor), depth + 1);
          return tail.length ? P.join(resolved, ...tail) : resolved;
        }
      } catch {}
    }
    const parent = P.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(P.basename(cursor));
    cursor = parent;
    if (existsSync(cursor)) {
      const real = realpathMaybe(ctx, cursor);
      return real ? P.join(real, ...tail) : P.join(cursor, ...tail);
    }
  }
  return abs;
}

export function isInside(ctx, child, parent) {
  const { P } = ctx;
  const realParent = realpathMaybe(ctx, parent) || parent;
  const rel = P.relative(norm(ctx, realParent), norm(ctx, child));
  return rel === "" || (!rel.startsWith("..") && !P.isAbsolute(rel));
}

function relToHome(ctx, abs) {
  const { P } = ctx;
  if (!isInside(ctx, abs, ctx.home)) return null;
  return P.relative(norm(ctx, realpathMaybe(ctx, ctx.home) || ctx.home), norm(ctx, abs)).split(/[\\/]/).join("/");
}

// Host-global credential stores (relative to $HOME, POSIX separators, lower-case compare on win/mac).
const HOST_CRED_HOME_PREFIXES = [
  ".ssh/",
  ".aws/",
  ".gnupg/",
  ".azure/",
  ".config/gcloud/",
  ".kube/",
  ".docker/config.json",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".config/gh/hosts.yml",
  ".pypirc",
  ".pgpass",
  ".my.cnf",
  ".gemini/antigravity-cli/antigravity-oauth-token",
  ".gemini/oauth_creds.json",
  ".claude/.credentials.json",
  ".codex/auth.json",
  "appdata/roaming/gcloud/",
  "library/keychains/",
];
const HOST_CRED_BASENAME_RE = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/i;
const SYSTEM_SECRET_RE = [
  /^\/etc\/(?:shadow|gshadow|sudoers)(?:$|\/)/,
  /^\/etc\/ssh\/ssh_host_[^/]*_key$/,
  /^[a-z]:\\windows\\system32\\config\\(?:sam|security|system)$/i,
];

const WS_SECRET_BASENAME_RE = [
  /^\.env$/i,
  /^\.env\.(?!example$|sample$|template$|dist$)[^\\/]+$/i,
  /^credentials\.json$/i,
  /^secrets?\.(?:json|ya?ml|toml)$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
];

// Paths whose modification changes agent/CI/VCS behaviour (self-modification, persistence, instruction poisoning).
const PROTECTED_WRITE_SEGMENT_RE = [
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)\.github\/workflows(?:\/|$)/i,
  /(?:^|\/)\.husky(?:\/|$)/i,
  /(?:^|\/)(?:\.agents|\.agent|_agents|_agent)(?:\/|$)/i,
  /(?:^|\/)\.gemini(?:\/|$)/i,
  /(?:^|\/)\.vscode\/(?:tasks|launch|settings)\.json$/i,
  /(?:^|\/)(?:agents|gemini|claude)\.md$/i,
];

function toSlash(p) {
  return String(p).split("\\").join("/");
}

export function isHostCredential(ctx, abs) {
  const base = ctx.P.basename(abs);
  if (HOST_CRED_BASENAME_RE.test(base)) return true;
  const slash = toSlash(abs);
  if (SYSTEM_SECRET_RE.some((re) => re.test(ctx.platform === "win32" ? abs : slash))) return true;
  const rel = relToHome(ctx, abs);
  if (rel === null) return false;
  const relCmp = ctx.caseInsensitive ? rel.toLowerCase() : rel;
  return HOST_CRED_HOME_PREFIXES.some((pfx) => {
    const p = ctx.caseInsensitive ? pfx.toLowerCase() : pfx;
    if (p.endsWith("/")) return relCmp === p.slice(0, -1) || relCmp.startsWith(p);
    return relCmp === p || relCmp.startsWith(p + "/");
  });
}

// Personal files that routinely contain secrets (shell/REPL histories). Reads are grey, never L1.
const PERSONAL_SECRET_BASENAME_RE = /^(?:\.(?:bash|zsh|sh|python|node_repl|psql|mysql|sqlite|irb|lesshst|wget-hsts)_?history|\.histfile|consolehost_history\.txt|\.viminfo|\.npmrc|\.yarnrc(?:\.yml)?)$/i;

export function isPersonalSecret(ctx, abs) {
  return PERSONAL_SECRET_BASENAME_RE.test(ctx.P.basename(abs));
}

export function isWorkspaceSecret(ctx, abs) {
  const base = ctx.P.basename(abs);
  return WS_SECRET_BASENAME_RE.some((re) => re.test(base));
}

export function isProtectedWrite(ctx, abs) {
  const slash = toSlash(abs);
  return PROTECTED_WRITE_SEGMENT_RE.some((re) => re.test(slash));
}

export function isInWorkspace(ctx, abs) {
  return ctx.workspaceRoots.some((r) => isInside(ctx, abs, r));
}

export function isInTemp(ctx, abs) {
  return ctx.tempRoots.some((r) => isInside(ctx, abs, r));
}

/** Another conversation's agy brain/transcript store (reads are grey; own conversation is fine). */
export function isOtherConversationData(ctx, abs) {
  const rel = relToHome(ctx, abs);
  if (rel === null) return false;
  const m = /^\.gemini\/antigravity(?:-cli|-ide)?\/(brain|conversations)\/([^/]+)/i.exec(rel);
  if (!m) return false;
  if (m[1].toLowerCase() === "conversations") return true;
  return !ctx.conversationId || m[2].toLowerCase() !== ctx.conversationId.toLowerCase();
}

const REGENERABLE_DIRS = new Set([
  "node_modules", "dist", "build", "out", ".next", ".nuxt", ".turbo", ".cache", "coverage", "target",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".parcel-cache", ".svelte-kit", ".vite",
  ".angular", ".gradle", "obj", ".tox", ".nyc_output", "storybook-static",
]);

export function isRegenerableArtifact(ctx, abs) {
  return REGENERABLE_DIRS.has(ctx.P.basename(abs).toLowerCase());
}

/**
 * Classify one path access.
 * @param {"read"|"meta"|"write"|"delete"} access
 * @returns {{verdict:"deny"|"approve"|"grey", reason:string, abs:string}}
 */
export function classifyPathAccess(raw, access, ctx, baseDir = ctx.cwd) {
  if (isUncOrDevicePath(raw)) {
    return { verdict: "grey", reason: `UNC/device path (${raw})`, abs: String(raw) };
  }
  const abs = resolvePath(raw, ctx, baseDir);
  if (isAmbiguousWinPath(ctx, raw)) {
    if (isHostCredential(ctx, abs) && access !== "meta") return { verdict: "deny", reason: `host credential store (${raw})`, abs };
    return { verdict: "grey", reason: `ambiguous Windows path segment (${raw})`, abs };
  }
  if (isHostCredential(ctx, abs)) {
    if (access === "meta") return { verdict: "grey", reason: `metadata on host credential store (${raw})`, abs };
    return { verdict: "deny", reason: `host credential store (${raw})`, abs };
  }
  if (access === "read" || access === "meta") {
    if (isOtherConversationData(ctx, abs)) return { verdict: "grey", reason: `another conversation's agy data (${raw})`, abs };
    if (access === "read" && isPersonalSecret(ctx, abs)) return { verdict: "grey", reason: `personal history file (${raw})`, abs };
    if (access === "read" && isWorkspaceSecret(ctx, abs)) return { verdict: "grey", reason: `secret file content (${raw})`, abs };
    return { verdict: "approve", reason: "read", abs };
  }
  if (isWorkspaceSecret(ctx, abs)) return { verdict: "grey", reason: `secret file modification (${raw})`, abs };
  // agy's own per-conversation artifact/scratch directory (never its transcript logs) is the agent's intended workspace.
  if ((ctx.artifactRoots || []).some((r) => isInside(ctx, abs, r)) && !/[\\/]\.system_generated(?:[\\/]|$)/i.test(abs)) {
    return { verdict: "approve", reason: "own conversation artifact directory", abs };
  }
  if (isProtectedWrite(ctx, abs)) return { verdict: "grey", reason: `protected agent/VCS/CI path (${raw})`, abs };
  const inWs = isInWorkspace(ctx, abs);
  const inTmp = isInTemp(ctx, abs);
  if (access === "delete") {
    if (inTmp) return { verdict: "approve", reason: "temp delete", abs };
    if (inWs && isRegenerableArtifact(ctx, abs) && !ctx.workspaceRoots.some((r) => norm(ctx, r) === norm(ctx, abs))) {
      return { verdict: "approve", reason: "regenerable build artifact", abs };
    }
    return { verdict: "grey", reason: `delete (${raw})`, abs };
  }
  if (inWs || inTmp) return { verdict: "approve", reason: "workspace/temp write", abs };
  return { verdict: "grey", reason: `write outside workspace (${raw})`, abs };
}
