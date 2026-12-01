// Search and stream tools (grep/rg family, findstr, Select-String, find, sed, awk). Every path argument goes
// through the shared path check (find -delete as a delete of its roots). sed follows a strict option allowlist;
// grep/rg/find/awk denylist the options and program constructs that run programs or touch other files (rg --pre,
// find -exec with a non-read command, awk system()/getline/redirection/-f).

import { resolvePath, expandHomeAndEnv, realpathMaybe } from "../paths.mjs";
import { grey, splitArgs, readPaths, approve, checkPathWord, worst, wordIsDynamic, homeOnlyExpansion, isAbsoluteLike, isAncestorOrSame, PLAIN_WORD, stripPrefixes, lowerHead, META_COMMANDS, READ_COMMANDS, nestedClassifyStatement as classifyStatement, writePaths } from "./common.mjs";
import { parseGit } from "./git.mjs";

export function classifySearch(n, args, st, opts) {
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
export function upstreamListsSafeFiles(upstream, st, opts) {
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

export function classifyFind(args, st, opts) {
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

export function classifySed(args, st, opts) {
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

export function classifyAwk(args, st, opts) {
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
