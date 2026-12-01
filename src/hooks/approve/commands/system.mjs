// Pure / informational commands (PURE_COMMANDS): L1 by name, with read-only subcommand allowlists for system
// tools (systemctl, launchctl, reg, sc, ip, ...) and secret-dump checks for environment printers. Options of
// pure commands are not allowlisted.

import { approve, grey, SECRETISH_NAME_RE, envNameVerdict, worst, splitArgs, writePaths } from "./common.mjs";
import { scriptblockIsPure } from "./pwsh-expr.mjs";

// Pure, side-effect-free commands with no meaningful path arguments.
export const PURE_COMMANDS = new Set([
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

export function classifyPure(n, args, st, opts) {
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
