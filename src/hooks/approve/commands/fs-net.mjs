// File mutations (touch, cp, mv, ln, rm, chmod, tar, ...) and network clients. Mutated paths must pass the shared
// path check (workspace writes); options are vetted by a denylist. curl follows a strict option allowlist; wget
// and other HTTP clients denylist upload/header options and are L1 only for localhost; ssh/scp/nc-style tools
// are grey except local-only rsync. File mutation names are posix-style; PowerShell aliases are resolved before
// these handlers run.

import { classifyPathAccess, resolvePath, expandHomeAndEnv, isHostCredential } from "../paths.mjs";
import { splitArgs, writePaths, approve, checkPathWord, worst, grey, deny, shortLetters, hasFlag, readPaths } from "./common.mjs";

function baseWritable(st, ctx) {
  if (st.baseUnknown) return false;
  return classifyPathAccess(ctx.P.join(st.base, "__probe__"), "write", ctx, st.base).verdict === "approve";
}

export function classifyFileMutation(n, args, st, opts) {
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

export function classifyNetwork(n, args, st, opts) {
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
