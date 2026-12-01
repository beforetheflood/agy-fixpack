// L0 (hard deny) and L1 (deterministic auto-approve) classification of shell commands for run_command.
// Everything not provably safe is "grey" and is escalated to L2 (LLM judge) or handed back to agy's native policy.
//
// Verdict vocabulary: "deny" (L0) > "grey" (needs L2/native) > "approve" (L1).
//
// This file is the dispatcher (statement splitting, L0 hard denies, L1 routing). The per-area handlers live in
// ./commands/*.mjs; shared vocabulary and helpers in ./commands/common.mjs.

import { parseShell, SUB_PLACEHOLDER } from "./shell-parse.mjs";
import { isHostCredential, resolvePath, expandHomeAndEnv, isInWorkspace } from "./paths.mjs";
import { grey, approve, INTERPRETERS, NET_FETCH, deny, worst, stripPrefixes, lowerHead, isFlag, envNameVerdict, classifySubs, checkPathWord, changeDirectory, wordIsDynamic, hasPathSep, PRIV_ESC, SSRF_RE, NET_CAPABLE, SHELLS_PWSH, SHELLS_POSIX, splitArgs, shortLetters, hasFlag, isCatastrophicTarget, DB_CLIENTS, isVersionOrHelp, readPaths, META_COMMANDS, READ_COMMANDS, writePaths, registerDispatcher } from "./commands/common.mjs";
import { classifyFileMutation, classifyNetwork } from "./commands/fs-net.mjs";
import { parseGit, classifyGit } from "./commands/git.mjs";
import { classifyInfra, classifyCloudCli } from "./commands/infra.mjs";
import { classifyPwshExpression, PS_ALIASES } from "./commands/pwsh-expr.mjs";
import { classifyPwshCmdlet, classifyCmdBuiltin } from "./commands/pwsh.mjs";
import { upstreamListsSafeFiles, classifySearch, classifyFind, classifySed, classifyAwk } from "./commands/search.mjs";
import { PURE_COMMANDS, classifyPure } from "./commands/system.mjs";
import { classifyToolchain } from "./commands/toolchains.mjs";

export { worst };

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

registerDispatcher({ classifyCommand, classifyStatement });
