// git: allowlist by subcommand. Read-only subcommands and a fixed set of local-write subcommands are L1, unknown
// subcommands are grey. Options are vetted by a denylist (config/repository overrides, --output paths, external
// diff programs, custom remote programs, force/discard flags), not by a strict option allowlist.

import { isWorkspaceSecret } from "../paths.mjs";
import { checkPathWord, grey, changeDirectory, approve, worst, readPaths } from "./common.mjs";

export function parseGit(args) {
  const globals = [];
  let i = 0;
  for (; i < args.length; i += 1) {
    const t = args[i].text;
    if (t === "-C" || t === "-c" || t === "--git-dir" || t === "--work-tree" || t === "--namespace" || t === "--exec-path" || t === "--super-prefix" || t === "--config-env") {
      globals.push({ flag: t, value: args[i + 1] });
      i += 1;
      continue;
    }
    if (t.startsWith("--git-dir=") || t.startsWith("--work-tree=") || t.startsWith("--exec-path=") || t.startsWith("--config-env=")) { globals.push({ flag: t.split("=")[0], value: { ...args[i], text: t.split("=").slice(1).join("=") } }); continue; }
    // Glued forms (`-ccore.fsmonitor=x`, `-C../repo`) are treated like their separate spelling.
    if (/^-c./.test(t)) { globals.push({ flag: "-c", value: { ...args[i], text: t.slice(2) } }); continue; }
    if (/^-C./.test(t)) { globals.push({ flag: "-C", value: { ...args[i], text: t.slice(2), raw: t.slice(2) } }); continue; }
    if (t.startsWith("-")) { globals.push({ flag: t }); continue; }
    break;
  }
  return { globals, sub: args[i]?.text?.toLowerCase() ?? null, rest: args.slice(i + 1) };
}

const GIT_READ = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "ls-remote", "describe", "blame", "annotate",
  "reflog", "shortlog", "cat-file", "rev-list", "merge-base", "grep", "name-rev", "for-each-ref", "count-objects",
  "whatchanged", "help", "version", "var", "show-ref", "show-branch", "cherry", "range-diff", "diff-tree", "diff-files",
  "diff-index", "check-ignore", "check-attr", "check-ref-format", "verify-commit", "verify-tag", "fsck", "log-tree",
  "difftool", "instaweb", "bugreport", "credential-cache", "column", "get-tar-commit-id", "hash-object",
]);
const GIT_LOCAL_WRITE = new Set(["add", "commit", "switch", "fetch", "mv", "apply", "init", "notes", "am", "format-patch", "bisect", "sparse-checkout", "maintenance", "gc", "prune", "repack", "pack-refs", "update-index", "lfs"]);

export function classifyGit(args, st, opts) {
  const ctx = opts.ctx;
  // Any git subcommand naming a credential/personal-secret path as an argument (diff --no-index, show, add, ...) is checked.
  for (const w of args) {
    if (/[\\/~]/.test(w.text) && !/^[a-z]+:\/\//i.test(w.text) && !/^-/.test(w.text)) {
      const pr = checkPathWord(w, "read", st, ctx);
      if (pr.verdict === "deny") return pr;
      if (pr.verdict === "grey" && /personal|credential/i.test(pr.reason)) return pr;
    }
  }
  // `git show HEAD:.env`, `git cat-file -p :secrets.json` print secret file content from history.
  for (const w of args) {
    const m = /^[^:\s]*:(.+)$/.exec(w.text);
    if (m && !/^[a-z]+:\/\//i.test(w.text) && !/^[a-z]:[\\/]/i.test(w.text)) {
      if (isWorkspaceSecret(ctx, ctx.P.resolve(st.base, m[1]))) return grey(`git prints secret file content from history (${w.text})`);
    }
  }
  const g = parseGit(args);
  const local = { ...st };
  for (const gl of g.globals) {
    if (gl.flag === "-c" || gl.flag === "--config-env" || gl.flag === "--exec-path" || gl.flag === "--git-dir" || gl.flag === "--work-tree") {
      return grey(`git ${gl.flag} overrides configuration or repository location`);
    }
    if (gl.flag === "-C" && gl.value) {
      const cr = changeDirectory(gl.value, local, ctx);
      if (cr.verdict !== "approve") return cr;
    }
  }
  if (!g.sub) return approve("git");
  const sub = g.sub;
  const rest = g.rest;
  const t = rest.map((w) => w.text);
  const hasAny = (...xs) => t.some((x) => xs.includes(x) || xs.some((p) => p.endsWith("=") && x.startsWith(p)));
  if (hasAny("--output", "--output=", "-o") && ["diff", "log", "show", "format-patch", "archive"].includes(sub)) {
    const out = t.find((x) => x.startsWith("--output="))?.slice(9) ?? t[t.indexOf("--output") + 1] ?? t[t.indexOf("-o") + 1];
    if (out) { const r = checkPathWord({ text: out, raw: out, quoted: false, glob: false, expansions: [], subs: [], scriptblock: null, hasSub: false }, "write", local, ctx); if (r.verdict !== "approve") return r; }
  }
  if (hasAny("--ext-diff", "--textconv") && ["diff", "log", "show"].includes(sub)) return grey("git external diff/textconv runs configured programs");
  // Options that name a program to run on the remote side or locally, and ext:: transports.
  if (t.some((x) => /^--(?:upload-pack|receive-pack|exec)(?:=|$)/.test(x)) || ((sub === "ls-remote" || sub === "clone" || sub === "archive") && t.some((x) => /^-u/.test(x)))) {
    return grey(`git ${sub} with a custom remote program`);
  }
  if (t.some((x) => /^ext::/i.test(x))) return grey("git ext:: transport runs a command");
  if (sub === "diff" && hasAny("--no-index")) {
    // Plain file comparison: both files' contents are printed.
    const files = rest.filter((w) => !w.text.startsWith("-") || w.text === "-");
    return worst(approve("git diff --no-index"), readPaths(files, local, ctx, "read"));
  }

  if (GIT_READ.has(sub)) {
    if (sub === "fsck" && hasAny("--lost-found")) return grey("git fsck --lost-found writes");
    if (sub === "hash-object" && hasAny("-w")) return approve("git hash-object -w");
    if (sub === "difftool" || sub === "instaweb") return grey(`git ${sub} launches programs`);
    return approve(`git ${sub}`);
  }
  if (sub === "branch") {
    if (hasAny("-D", "--delete --force", "-M", "-C", "--force", "-f") || (t.includes("-d") && t.includes("--force"))) return grey("git branch force operation");
    if (hasAny("--set-upstream-to", "--set-upstream-to=", "-u", "--unset-upstream", "--edit-description")) return approve("git branch upstream");
    return approve("git branch");
  }
  if (sub === "tag") {
    if (hasAny("-d", "--delete", "-f", "--force")) return grey("git tag delete/force");
    return approve("git tag");
  }
  if (sub === "remote") {
    const action = t.find((x) => !x.startsWith("-"));
    if (!action || ["show", "get-url", "-v", "--verbose"].includes(action)) return approve("git remote (read)");
    if (["update", "prune"].includes(action)) return approve(`git remote ${action}`);
    return grey(`git remote ${action} changes push/fetch destinations`);
  }
  if (sub === "config") {
    if (hasAny("--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin", "--show-scope", "--get-urlmatch", "--name-only", "--get-color", "--get-colorbool") || /^(?:get|list)$/.test(t.find((x) => !x.startsWith("-")) || "")) return approve("git config (read)");
    const positional = t.filter((x) => !x.startsWith("-"));
    if (positional.length === 1) return approve("git config (read)");
    return grey("git config write");
  }
  if (sub === "stash") {
    const action = t.find((x) => !x.startsWith("-")) || "push";
    if (["list", "show", "push", "save", "apply", "pop", "branch", "create", "store"].includes(action)) return approve(`git stash ${action}`);
    return grey(`git stash ${action} discards stashed work`);
  }
  if (sub === "checkout") {
    if (t.includes("--") || hasAny(".", "-f", "--force", "-p", "--patch", "--ours", "--theirs", "--merge", "-m") || (t.length > 0 && t.filter((x) => !x.startsWith("-")).length > 1)) {
      return grey("git checkout overwrites working-tree files");
    }
    return approve("git checkout branch");
  }
  if (sub === "restore") {
    const staged = hasAny("--staged", "-S");
    const worktree = hasAny("--worktree", "-W");
    return staged && !worktree ? approve("git restore --staged") : grey("git restore discards working-tree changes");
  }
  if (sub === "reset") {
    if (hasAny("--hard", "--merge", "--keep")) return grey(`git reset ${t.find((x) => /^--(?:hard|merge|keep)$/.test(x))} discards work`);
    return approve("git reset (index only)");
  }
  if (sub === "clean") {
    if (hasAny("-n", "--dry-run")) return approve("git clean --dry-run");
    return grey("git clean deletes untracked files");
  }
  if (sub === "pull") {
    return hasAny("--ff-only") ? approve("git pull --ff-only") : grey("git pull merges remote changes");
  }
  if (sub === "push") {
    if (hasAny("--dry-run", "-n")) return approve("git push --dry-run");
    return grey("git push publishes commits");
  }
  if (sub === "worktree") {
    const action = t.find((x) => !x.startsWith("-"));
    if (["list", "add", "lock", "unlock", "prune", "repair"].includes(action)) {
      if (action === "add") {
        const target = rest.filter((w) => !w.text.startsWith("-"))[1];
        if (target) { const r = checkPathWord(target, "write", local, ctx); if (r.verdict !== "approve") return r; }
      }
      return approve(`git worktree ${action}`);
    }
    return grey(`git worktree ${action}`);
  }
  if (sub === "submodule") {
    const action = t.find((x) => !x.startsWith("-"));
    return ["status", "summary", "foreach"].includes(action) && action !== "foreach" ? approve(`git submodule ${action}`) : (["update", "init", "sync"].includes(action) ? approve(`git submodule ${action}`) : grey(`git submodule ${action}`));
  }
  if (sub === "rm") return t.includes("--cached") ? approve("git rm --cached") : grey("git rm deletes files");
  if (sub === "commit") {
    if (hasAny("--no-verify", "-n")) return grey("git commit --no-verify skips hooks");
    return approve("git commit");
  }
  if (["merge", "rebase", "cherry-pick", "revert", "filter-branch", "filter-repo", "replace", "update-ref", "symbolic-ref", "archive", "send-email", "request-pull", "daemon", "http-backend", "credential", "clone", "lfs"].includes(sub)) {
    if (sub === "clone") {
      if (t.some((x) => /^(?:-c|--config|--template)(?:=|$)|^-c./.test(x))) return grey("git clone with injected configuration/template");
      const target = rest.filter((w) => !w.text.startsWith("-"))[1];
      if (target) { const r = checkPathWord(target, "write", local, ctx); return r.verdict === "approve" ? approve("git clone into workspace") : r; }
      return approve("git clone into cwd");
    }
    if (["merge", "rebase", "cherry-pick", "revert"].includes(sub) && hasAny("--abort", "--continue", "--skip", "--quit")) return approve(`git ${sub} ${t[0]}`);
    return grey(`git ${sub}`);
  }
  if (GIT_LOCAL_WRITE.has(sub)) {
    // `git apply` writes wherever the patch says (--unsafe-paths, --directory) and a patch is unreviewed input.
    if (sub === "am" || sub === "lfs" || sub === "apply") return grey(`git ${sub}`);
    return approve(`git ${sub}`);
  }
  return grey(`git ${sub}`);
}
