// Dialect-aware, conservative shell command parser for the agy-fixpack PreToolUse gate.
// Supports POSIX sh/bash/zsh, Windows PowerShell 5.1 / PowerShell 7+, and cmd.exe.
// Never executes anything. When the syntax is too dynamic to reason about it reports `ok:false`
// so callers can escalate (never approve) the command.

export const SUB_PLACEHOLDER = "\u0001";

/**
 * @typedef {{src:string, dialect:string}} Sub
 * @typedef {{text:string, raw:string, quoted:boolean, glob:boolean, expansions:string[], subs:Sub[], scriptblock:(string|null), hasSub:boolean}} Word
 * @typedef {{op:string, fd:string, target:(Word|null)}} Redirect
 * @typedef {{words:Word[], redirects:Redirect[], pipeline:number, pipeIndex:number, background:boolean, connector:string}} Statement
 */

function newWord() {
  return { text: "", raw: "", quoted: false, glob: false, expansions: [], subs: [], scriptblock: null, hasSub: false, started: false };
}

function finalizeWord(w) {
  delete w.started;
  return w;
}

/**
 * Find the index of the matching closer for an opener at `start` (src[start] is the opener char).
 * Respects quotes for the dialect and nested openers. Returns -1 when unbalanced.
 */
export function findMatching(src, start, open, close, dialect) {
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (dialect === "posix") {
      if (ch === "\\") { i += 1; continue; }
      if (ch === "$" && src[i + 1] === "'") {
        const d = decodeAnsiC(src, i);
        if (!d) return -1;
        i = d.end;
        continue;
      }
      if (ch === "'") { const j = src.indexOf("'", i + 1); if (j < 0) return -1; i = j; continue; }
      if (ch === '"') {
        let j = i + 1;
        for (; j < src.length; j += 1) {
          if (src[j] === "\\") { j += 1; continue; }
          if (src[j] === '"') break;
        }
        if (j >= src.length) return -1;
        i = j;
        continue;
      }
      if (ch === "`" && open !== "`") {
        const j = src.indexOf("`", i + 1);
        if (j < 0) return -1;
        i = j;
        continue;
      }
    } else if (dialect === "pwsh") {
      if (ch === "`") { i += 1; continue; }
      if (ch === "'") {
        let j = i + 1;
        for (; j < src.length; j += 1) {
          if (src[j] === "'" && src[j + 1] === "'") { j += 1; continue; }
          if (src[j] === "'") break;
        }
        if (j >= src.length) return -1;
        i = j;
        continue;
      }
      if (ch === '"') {
        let j = i + 1;
        for (; j < src.length; j += 1) {
          if (src[j] === "`") { j += 1; continue; }
          if (src[j] === '"' && src[j + 1] === '"') { j += 1; continue; }
          if (src[j] === '"') break;
        }
        if (j >= src.length) return -1;
        i = j;
        continue;
      }
    } else if (dialect === "cmd") {
      if (ch === "^") { i += 1; continue; }
      if (ch === '"') { const j = src.indexOf('"', i + 1); if (j < 0) return -1; i = j; continue; }
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const GLOB_RE = /[*?[]/;

const ANSI_C_SIMPLE = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };

/**
 * Decode a bash ANSI-C quoted string `$'...'` starting at src[i] === "$".
 * Returns {text, end} (end = index of the closing quote) or null when the string is unterminated or uses an
 * escape that cannot be decoded safely (control-character escapes, NUL), so callers fail closed.
 */
export function decodeAnsiC(src, i) {
  let text = "";
  for (let j = i + 2; j < src.length; j += 1) {
    const c = src[j];
    if (c === "'") return { text, end: j };
    if (c !== "\\") { text += c; continue; }
    const e = src[j + 1];
    if (e === undefined) return null;
    const rest = src.slice(j + 1);
    let m;
    if (Object.prototype.hasOwnProperty.call(ANSI_C_SIMPLE, e)) {
      text += ANSI_C_SIMPLE[e];
      j += 1;
    } else if ((m = /^x([0-9A-Fa-f]{1,2})/.exec(rest))) {
      text += String.fromCharCode(parseInt(m[1], 16));
      j += m[0].length;
    } else if ((m = /^u([0-9A-Fa-f]{1,4})/.exec(rest)) || (m = /^U([0-9A-Fa-f]{1,8})/.exec(rest))) {
      const cp = parseInt(m[1], 16);
      if (cp > 0x10ffff) return null;
      text += String.fromCodePoint(cp);
      j += m[0].length;
    } else if ((m = /^[0-7]{1,3}/.exec(rest))) {
      text += String.fromCharCode(parseInt(m[0], 8) & 0xff);
      j += m[0].length;
    } else {
      // `\cX` control characters and unknown escapes: refuse instead of guessing.
      return null;
    }
    if (text.includes("\0")) return null;
  }
  return null;
}

/**
 * @param {string} src
 * @param {"posix"|"pwsh"|"cmd"} dialect
 * @returns {{ok:true, statements:Statement[]} | {ok:false, reason:string}}
 */
export function parseShell(src, dialect) {
  if (typeof src !== "string") return { ok: false, reason: "command is not a string" };
  if (src.length > 20000) return { ok: false, reason: "command too long to analyze" };
  try {
    if (dialect === "pwsh") return parsePwsh(src);
    if (dialect === "cmd") return parseCmd(src);
    return parsePosix(src);
  } catch (err) {
    return { ok: false, reason: `parse error: ${err?.message || err}` };
  }
}

class Builder {
  constructor(src = null) {
    // When `src` is given (PowerShell), words record their source span and statements keep the source so that
    // expression statements can be re-read verbatim.
    this.src = src;
    this.at = 0;
    this.wordBegin = 0;
    this.statements = [];
    this.pipeline = 0;
    this.pipeIndex = 0;
    this.connector = "";
    this.cur = this.newStatement();
    this.word = newWord();
    this.pendingRedirect = null;
  }
  newStatement() {
    const s = { words: [], redirects: [], pipeline: this.pipeline, pipeIndex: this.pipeIndex, background: false, connector: this.connector };
    if (this.src !== null) s.source = this.src;
    return s;
  }
  pushWord() {
    if (!this.word.started) return;
    const w = finalizeWord(this.word);
    if (this.src !== null) {
      w.begin = this.wordBegin;
      w.end = this.at;
    }
    if (this.pendingRedirect) {
      this.pendingRedirect.target = w;
      this.cur.redirects.push(this.pendingRedirect);
      this.pendingRedirect = null;
    } else {
      this.cur.words.push(w);
    }
    this.word = newWord();
  }
  addRedirect(op, fd, needsTarget) {
    this.pushWord();
    if (this.pendingRedirect) throw new Error("redirect without target");
    const r = { op, fd, target: null };
    if (needsTarget) this.pendingRedirect = r;
    else this.cur.redirects.push(r);
  }
  endStatement(sep) {
    this.pushWord();
    if (this.pendingRedirect) throw new Error("redirect without target");
    if (sep === "&") this.cur.background = true;
    if (this.cur.words.length > 0 || this.cur.redirects.length > 0) this.statements.push(this.cur);
    if (sep === "|") {
      this.pipeIndex += 1;
    } else {
      this.pipeline += 1;
      this.pipeIndex = 0;
    }
    this.connector = sep;
    this.cur = this.newStatement();
  }
  add(chs, { quoted = false, raw = chs } = {}) {
    this.word.started = true;
    this.word.text += chs;
    this.word.raw += raw;
    if (quoted) this.word.quoted = true;
  }
  addGlobChar(ch) {
    this.add(ch);
    this.word.glob = true;
  }
  addExpansion(name, raw) {
    this.word.started = true;
    this.word.text += raw;
    this.word.raw += raw;
    this.word.expansions.push(name);
  }
  addSub(inner, dialect, raw) {
    this.word.started = true;
    this.word.text += SUB_PLACEHOLDER;
    this.word.raw += raw;
    this.word.subs.push({ src: inner, dialect });
    this.word.hasSub = true;
  }
  finish() {
    this.endStatement(";");
    return { ok: true, statements: this.statements };
  }
}

function readPosixVar(src, i) {
  // src[i] === "$"
  const next = src[i + 1];
  if (next === "{") {
    const end = findMatching(src, i + 1, "{", "}", "posix");
    if (end < 0) throw new Error("unbalanced ${");
    const inner = src.slice(i + 2, end);
    return { end, name: inner.replace(/[^A-Za-z0-9_].*$/s, ""), raw: src.slice(i, end + 1), complex: /[$`(]/.test(inner) };
  }
  const m = /^[A-Za-z_][A-Za-z0-9_]*|^[0-9@*#?$!-]/.exec(src.slice(i + 1));
  if (!m) return null;
  return { end: i + m[0].length, name: m[0], raw: "$" + m[0], complex: false };
}

function parsePosix(src) {
  const b = new Builder();
  const n = src.length;
  for (let i = 0; i < n; i += 1) {
    const ch = src[i];
    // Line continuation
    if (ch === "\\" && src[i + 1] === "\n") { i += 1; continue; }
    if (ch === "\\" && src[i + 1] === "\r" && src[i + 2] === "\n") { i += 2; continue; }
    if (ch === " " || ch === "\t") { b.pushWord(); continue; }
    if (ch === "\r") continue;
    if (ch === "\n") { b.endStatement(";"); continue; }
    if (ch === "#" && !b.word.started) {
      const j = src.indexOf("\n", i);
      i = j < 0 ? n : j - 1;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < n) b.add(src[i + 1], { quoted: true, raw: "\\" + src[i + 1] });
      i += 1;
      continue;
    }
    if (ch === "'") {
      const j = src.indexOf("'", i + 1);
      if (j < 0) return { ok: false, reason: "unbalanced single quote" };
      b.add(src.slice(i + 1, j), { quoted: true, raw: src.slice(i, j + 1) });
      if (i + 1 === j) b.word.started = true;
      i = j;
      continue;
    }
    if (ch === '"') {
      b.word.started = true;
      b.word.quoted = true;
      let j = i + 1;
      for (; j < n; j += 1) {
        const c = src[j];
        if (c === '"') break;
        if (c === "\\" && j + 1 < n && '$`"\\\n'.includes(src[j + 1])) {
          if (src[j + 1] !== "\n") b.add(src[j + 1], { quoted: true, raw: "\\" + src[j + 1] });
          j += 1;
          continue;
        }
        if (c === "$" && src[j + 1] === "(") {
          if (src[j + 2] === "(") {
            const end = findMatching(src, j + 1, "(", ")", "posix");
            if (end < 0) return { ok: false, reason: "unbalanced $((" };
            b.addExpansion("(arith)", src.slice(j, end + 1));
            j = end;
            continue;
          }
          const end = findMatching(src, j + 1, "(", ")", "posix");
          if (end < 0) return { ok: false, reason: "unbalanced $(" };
          b.addSub(src.slice(j + 2, end), "posix", src.slice(j, end + 1));
          j = end;
          continue;
        }
        if (c === "`") {
          const end = src.indexOf("`", j + 1);
          if (end < 0) return { ok: false, reason: "unbalanced backtick" };
          b.addSub(src.slice(j + 1, end), "posix", src.slice(j, end + 1));
          j = end;
          continue;
        }
        if (c === "$") {
          const v = readPosixVar(src, j);
          if (v) {
            if (v.complex) return { ok: false, reason: "complex parameter expansion" };
            b.addExpansion(v.name, v.raw);
            j = v.end;
            continue;
          }
        }
        b.add(c, { quoted: true });
      }
      if (j >= n) return { ok: false, reason: "unbalanced double quote" };
      i = j;
      continue;
    }
    if (ch === "$") {
      if (src[i + 1] === "(") {
        if (src[i + 2] === "(") {
          const end = findMatching(src, i + 1, "(", ")", "posix");
          if (end < 0) return { ok: false, reason: "unbalanced $((" };
          b.addExpansion("(arith)", src.slice(i, end + 1));
          i = end;
          continue;
        }
        const end = findMatching(src, i + 1, "(", ")", "posix");
        if (end < 0) return { ok: false, reason: "unbalanced $(" };
        b.addSub(src.slice(i + 2, end), "posix", src.slice(i, end + 1));
        i = end;
        continue;
      }
      if (src[i + 1] === "'") {
        // ANSI-C quoting $'...': backslash escapes (\' \xNN \NNN \uNNNN ...) are decoded the way bash does.
        const d = decodeAnsiC(src, i);
        if (!d) return { ok: false, reason: "undecodable or unbalanced $'...' string" };
        b.add(d.text, { quoted: true, raw: src.slice(i, d.end + 1) });
        b.word.started = true;
        i = d.end;
        continue;
      }
      const v = readPosixVar(src, i);
      if (v) {
        if (v.complex) return { ok: false, reason: "complex parameter expansion" };
        b.addExpansion(v.name, v.raw);
        i = v.end;
        continue;
      }
      b.add("$");
      continue;
    }
    if (ch === "`") {
      const end = src.indexOf("`", i + 1);
      if (end < 0) return { ok: false, reason: "unbalanced backtick" };
      b.addSub(src.slice(i + 1, end), "posix", src.slice(i, end + 1));
      i = end;
      continue;
    }
    if ((ch === "<" || ch === ">") && src[i + 1] === "(") {
      const end = findMatching(src, i + 1, "(", ")", "posix");
      if (end < 0) return { ok: false, reason: "unbalanced process substitution" };
      b.addSub(src.slice(i + 2, end), "posix", src.slice(i, end + 1));
      i = end;
      continue;
    }
    if (ch === "&" && src[i + 1] === "&") { b.endStatement("&&"); i += 1; continue; }
    if (ch === "|" && src[i + 1] === "|") { b.endStatement("||"); i += 1; continue; }
    if (ch === "|" && src[i + 1] === "&") { b.addRedirect(">&", "2", false); b.endStatement("|"); i += 1; continue; }
    if (ch === "|") { b.endStatement("|"); continue; }
    if (ch === ";") {
      if (src[i + 1] === ";") return { ok: false, reason: "case syntax" };
      b.endStatement(";");
      continue;
    }
    if (ch === "&" && src[i + 1] === ">") {
      const app = src[i + 2] === ">";
      b.addRedirect(app ? "&>>" : "&>", "&", true);
      i += app ? 2 : 1;
      continue;
    }
    if (ch === "&") { b.endStatement("&"); continue; }
    if (ch === "(" || ch === ")") {
      if (b.word.started) return { ok: false, reason: "unexpected parenthesis" };
      b.endStatement(";");
      continue;
    }
    if (ch === "<" || ch === ">") {
      // fd prefix: current word is all digits and adjacent
      let fd = ch === "<" ? "0" : "1";
      if (b.word.started && /^\d+$/.test(b.word.raw) && !b.word.quoted) {
        fd = b.word.raw;
        b.word = newWord();
      }
      if (ch === "<" && src[i + 1] === "<") {
        if (src[i + 2] === "<") {
          b.addRedirect("<<<", fd, true);
          i += 2;
          continue;
        }
        return { ok: false, reason: "here-document" };
      }
      let op = ch;
      let j = i + 1;
      if (ch === ">" && (src[j] === ">" || src[j] === "|")) { op += src[j]; j += 1; }
      else if (ch === "<" && src[j] === ">") { op += ">"; j += 1; }
      if (src[j] === "&") {
        // duplication: 2>&1, >&2, <&0, >&-
        const m = /^&(\d+|-)/.exec(src.slice(j));
        if (m) {
          b.addRedirect(op + m[0], fd, false);
          i = j + m[0].length - 1;
          continue;
        }
        b.addRedirect("&>", "&", true);
        i = j;
        continue;
      }
      b.addRedirect(op, fd, true);
      i = j - 1;
      continue;
    }
    if (GLOB_RE.test(ch) || ch === "{") {
      if (ch === "{" && !b.word.started && (src[i + 1] === " " || src[i + 1] === "\n" || i + 1 >= n)) continue; // group start
      b.addGlobChar(ch);
      continue;
    }
    if (ch === "}" && !b.word.started) continue; // group end
    if (ch === "~" && !b.word.started) {
      b.add("~");
      b.word.tilde = true;
      continue;
    }
    b.add(ch);
  }
  return b.finish();
}

function readPwshVar(src, i) {
  // src[i] === "$"
  const rest = src.slice(i + 1);
  if (rest.startsWith("{")) {
    const end = src.indexOf("}", i + 2);
    if (end < 0) throw new Error("unbalanced ${");
    return { end, name: src.slice(i + 2, end), raw: src.slice(i, end + 1) };
  }
  const m = /^(?:[A-Za-z_][A-Za-z0-9_]*:)?[A-Za-z_?^$][A-Za-z0-9_]*/.exec(rest);
  if (!m) return null;
  return { end: i + m[0].length, name: m[0], raw: "$" + m[0] };
}

function parsePwsh(src) {
  const b = new Builder(src);
  const n = src.length;
  for (let i = 0; i < n; i += 1) {
    const ch = src[i];
    b.at = i;
    if (!b.word.started) b.wordBegin = i;
    if (ch === "`" && (src[i + 1] === "\n" || (src[i + 1] === "\r" && src[i + 2] === "\n"))) {
      i += src[i + 1] === "\r" ? 2 : 1;
      continue;
    }
    if (ch === " " || ch === "\t") { b.pushWord(); continue; }
    if (ch === "\r") continue;
    if (ch === "\n") { b.endStatement(";"); continue; }
    if (ch === "<" && src[i + 1] === "#") return { ok: false, reason: "block comment" };
    if (ch === "#" && !b.word.started) {
      const j = src.indexOf("\n", i);
      i = j < 0 ? n : j - 1;
      continue;
    }
    if (ch === "`") {
      if (i + 1 < n) b.add(src[i + 1], { quoted: true, raw: "`" + src[i + 1] });
      i += 1;
      continue;
    }
    if (ch === "'" || ch === "‘" || ch === "’") {
      // A word that begins with a quote is a string literal; a backtick-escaped bareword (i`ex) is still a command name.
      if (!b.word.started) b.word.strLit = true;
      let j = i + 1;
      let text = "";
      for (; j < n; j += 1) {
        if (src[j] === "'" && src[j + 1] === "'") { text += "'"; j += 1; continue; }
        if (src[j] === "'" || src[j] === "’") break;
        text += src[j];
      }
      if (j >= n) return { ok: false, reason: "unbalanced single quote" };
      b.add(text, { quoted: true, raw: src.slice(i, j + 1) });
      b.word.started = true;
      i = j;
      continue;
    }
    if (ch === '"' || ch === "“" || ch === "”") {
      if (!b.word.started) b.word.strLit = true;
      b.word.started = true;
      b.word.quoted = true;
      let j = i + 1;
      for (; j < n; j += 1) {
        const c = src[j];
        if (c === "`") { if (j + 1 < n) b.add(src[j + 1], { quoted: true }); j += 1; continue; }
        if (c === '"' && src[j + 1] === '"') { b.add('"', { quoted: true }); j += 1; continue; }
        if (c === '"' || c === "”") break;
        if (c === "$" && src[j + 1] === "(") {
          const end = findMatching(src, j + 1, "(", ")", "pwsh");
          if (end < 0) return { ok: false, reason: "unbalanced $(" };
          b.addSub(src.slice(j + 2, end), "pwsh", src.slice(j, end + 1));
          j = end;
          continue;
        }
        if (c === "$") {
          const v = readPwshVar(src, j);
          if (v) { b.addExpansion(v.name, v.raw); j = v.end; continue; }
        }
        b.add(c, { quoted: true });
      }
      if (j >= n) return { ok: false, reason: "unbalanced double quote" };
      i = j;
      continue;
    }
    if ((ch === "$" || ch === "@") && src[i + 1] === "(") {
      const end = findMatching(src, i + 1, "(", ")", "pwsh");
      if (end < 0) return { ok: false, reason: "unbalanced subexpression" };
      b.addSub(src.slice(i + 2, end), "pwsh", src.slice(i, end + 1));
      i = end;
      continue;
    }
    if (ch === "@" && src[i + 1] === "{") {
      const end = findMatching(src, i + 1, "{", "}", "pwsh");
      if (end < 0) return { ok: false, reason: "unbalanced hashtable" };
      b.word.started = true;
      b.word.text += src.slice(i, end + 1);
      b.word.raw += src.slice(i, end + 1);
      b.word.scriptblock = src.slice(i + 2, end);
      b.word.hashtable = true;
      i = end;
      continue;
    }
    if (ch === "(") {
      const end = findMatching(src, i, "(", ")", "pwsh");
      if (end < 0) return { ok: false, reason: "unbalanced parenthesis" };
      if (b.word.started && /[A-Za-z0-9_\]]$/.test(b.word.text)) b.word.methodCall = true;
      b.addSub(src.slice(i + 1, end), "pwsh", src.slice(i, end + 1));
      i = end;
      continue;
    }
    if (ch === "{") {
      const end = findMatching(src, i, "{", "}", "pwsh");
      if (end < 0) return { ok: false, reason: "unbalanced script block" };
      b.word.started = true;
      b.word.text += src.slice(i, end + 1);
      b.word.raw += src.slice(i, end + 1);
      b.word.scriptblock = src.slice(i + 1, end);
      i = end;
      continue;
    }
    if (ch === "$") {
      const v = readPwshVar(src, i);
      if (v) { b.addExpansion(v.name, v.raw); i = v.end; continue; }
      b.add("$");
      continue;
    }
    if (ch === "&" && src[i + 1] === "&") { b.endStatement("&&"); i += 1; continue; }
    if (ch === "|" && src[i + 1] === "|") { b.endStatement("||"); i += 1; continue; }
    if (ch === "|") { b.endStatement("|"); continue; }
    if (ch === ";") { b.endStatement(";"); continue; }
    if (ch === "&") {
      // Call operator at statement start, background job otherwise.
      if (!b.word.started && b.cur.words.length === 0) {
        b.add("&");
        b.pushWord();
        continue;
      }
      b.endStatement("&");
      continue;
    }
    if (ch === "<") return { ok: false, reason: "PowerShell '<' operator" };
    if (ch === ">" || ((ch === "*" || /\d/.test(ch)) && src[i + 1] === ">" && !b.word.started)) {
      let fd = "1";
      let j = i;
      if (ch !== ">") { fd = ch; j = i + 1; }
      let op = ">";
      if (src[j + 1] === ">") { op = ">>"; j += 1; }
      const m = /^&(\d)/.exec(src.slice(j + 1));
      if (m) {
        b.addRedirect(op + m[0], fd, false);
        i = j + m[0].length;
        continue;
      }
      b.addRedirect(op, fd, true);
      i = j;
      continue;
    }
    if (ch === "*" || ch === "?" || ch === "[") {
      b.addGlobChar(ch);
      continue;
    }
    if (ch === "~" && !b.word.started) {
      b.add("~");
      continue;
    }
    // Unquoted commas build arrays (`Get-Content a.txt, b.txt`): every element is its own argument.
    if (ch === ",") { b.pushWord(); continue; }
    b.add(ch);
  }
  b.at = n;
  return b.finish();
}

function parseCmd(src) {
  const b = new Builder();
  const n = src.length;
  for (let i = 0; i < n; i += 1) {
    const ch = src[i];
    if (ch === "^") {
      if (src[i + 1] === "\n") { i += 1; continue; }
      if (src[i + 1] === "\r" && src[i + 2] === "\n") { i += 2; continue; }
      if (i + 1 < n) b.add(src[i + 1], { quoted: true, raw: "^" + src[i + 1] });
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === ",") { b.pushWord(); continue; }
    if (ch === "\r") continue;
    if (ch === "\n") { b.endStatement(";"); continue; }
    if (ch === '"') {
      const j = src.indexOf('"', i + 1);
      if (j < 0) return { ok: false, reason: "unbalanced double quote" };
      const inner = src.slice(i + 1, j);
      // %VAR% expands even inside quotes
      const parts = inner.split(/(%[^%\s]+%|![^!\s]+!)/);
      b.word.started = true;
      b.word.quoted = true;
      for (const part of parts) {
        if (/^%[^%\s]+%$|^![^!\s]+!$/.test(part)) b.addExpansion(part.slice(1, -1), part);
        else if (part) b.add(part, { quoted: true });
      }
      i = j;
      continue;
    }
    if (ch === "%" || ch === "!") {
      const m = (ch === "%" ? /^%([^%\s]+)%/ : /^!([^!\s]+)!/).exec(src.slice(i));
      if (m) { b.addExpansion(m[1], m[0]); i += m[0].length - 1; continue; }
      b.add(ch);
      continue;
    }
    if (ch === "@" && !b.word.started && b.cur.words.length === 0) continue; // echo-suppression prefix
    if (ch === "&" && src[i + 1] === "&") { b.endStatement("&&"); i += 1; continue; }
    if (ch === "|" && src[i + 1] === "|") { b.endStatement("||"); i += 1; continue; }
    if (ch === "&") { b.endStatement(";"); continue; }
    if (ch === "|") { b.endStatement("|"); continue; }
    if (ch === "(" || ch === ")") {
      if (b.word.started) { b.add(ch); continue; }
      b.endStatement(";");
      continue;
    }
    if (ch === "<" || ch === ">") {
      let fd = ch === "<" ? "0" : "1";
      if (b.word.started && /^\d$/.test(b.word.raw)) { fd = b.word.raw; b.word = newWord(); }
      let op = ch;
      let j = i;
      if (ch === ">" && src[j + 1] === ">") { op = ">>"; j += 1; }
      const m = /^&(\d)/.exec(src.slice(j + 1));
      if (m) { b.addRedirect(op + m[0], fd, false); i = j + m[0].length; continue; }
      b.addRedirect(op, fd, true);
      i = j;
      continue;
    }
    if (ch === "*" || ch === "?") { b.addGlobChar(ch); continue; }
    b.add(ch);
  }
  return b.finish();
}
