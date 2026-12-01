// PowerShell expression statements and script blocks: an expression is L1 only when it has no method calls,
// .NET static access, non-pure script blocks or unsafe assignments; the right-hand side of an assignment is
// classified as a statement of its own. PS_ALIASES maps PowerShell aliases to the commands they run.

import { parseShell, SUB_PLACEHOLDER } from "../shell-parse.mjs";
import { approve, classifySubs, worst, grey, envNameVerdict, deny, nestedClassifyCommand as classifyCommand, lowerHead } from "./common.mjs";

export const PS_ALIASES = {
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

export function classifyPwshExpression(words, st, opts, s) {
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
export function scriptblockIsPure(src, opts, st) {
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
