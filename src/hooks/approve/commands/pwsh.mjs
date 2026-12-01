// PowerShell cmdlets and cmd.exe builtins: allowlist by cmdlet/builtin name, plus read-only verb prefixes (Get-,
// Test-, Select-, ...) whose path-looking arguments are checked; parameters are otherwise not allowlisted.
// Unknown cmdlets are grey.

import { splitArgs, grey, SECRETISH_NAME_RE, approve, readPaths, writePaths, worst, checkPathWord, hasPathSep } from "./common.mjs";
import { classifyNetwork } from "./fs-net.mjs";
import { classifySearch } from "./search.mjs";
import { PURE_COMMANDS, classifyPure } from "./system.mjs";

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

export function classifyPwshCmdlet(n, args, st, opts) {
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

export function classifyCmdBuiltin(n, args, st, opts) {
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
