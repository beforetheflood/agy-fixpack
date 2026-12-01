// Option parsing shared by the toolchain handlers. Build tools and test runners take options that load
// configuration, plugins or code from a path, swap the shell, compiler or wrapper, or write build output
// somewhere. The handlers parse their options against an explicit allowlist (parseToolArgs, the classifyCurl
// approach): an unknown option is never L1, and a path-valued option must resolve inside the workspace (or, for
// build output, to a writable location).

import { isInWorkspace, resolvePath } from "../paths.mjs";
import { grey, wordIsDynamic, homeOnlyExpansion, isAbsoluteLike, checkPathWord, refsVerdict } from "./common.mjs";

/** A path that the tool loads, runs or treats as its project: it must resolve inside the workspace. */
export function wsPathVerdict(word, st, ctx, label) {
  const text = word?.text;
  if (!text) return grey(`${label} without a path`);
  if ((wordIsDynamic(word) && !homeOnlyExpansion(word, ctx)) || (st.baseUnknown && !isAbsoluteLike(text, ctx))) return grey(`${label}: dynamic or unresolved path (${word.raw || text})`);
  const pr = checkPathWord(word, "read", st, ctx);
  if (pr.verdict === "deny") return pr;
  if (!isInWorkspace(ctx, resolvePath(text, ctx, st.base))) return grey(`${label} points outside the workspace (${text})`);
  return null;
}

/** Does a positional look like a filesystem path (as opposed to a test name, package or target)? */
export function looksLikePath(text) {
  return /^(?:\.|\/|\\|~|[A-Za-z]:[\\/]|\$)/.test(text) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(text);
}

export function checkOptValue(kind, word, st, ctx, label) {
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
export function optMap({ bool = "", opt = "", optnum = "", grey: greyNames = "", value = {} } = {}) {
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
export function parseToolArgs(args, spec, st, ctx, label) {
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
// Compiler options that load code or replace parts of the toolchain.
export const TOOLCHAIN_FLAG_RE = /(?:^|[\s,])-(?:fplugin|B|wrapper|specs|Xclang|Xplugin|load|-plugin|plugin|-sysroot|isysroot|fuse-ld)/;
