// Classification of non-shell agy tool calls (file tools, meta tools, browser, MCP, subagents).

import { classifyPathAccess, isUncOrDevicePath } from "./paths.mjs";
import { classifyCommand, worst } from "./commands.mjs";

const approve = (reason) => ({ verdict: "approve", reason, layer: "L1" });
const grey = (reason) => ({ verdict: "grey", reason, layer: "L2" });
const deny = (reason) => ({ verdict: "deny", reason, layer: "L0" });

export const READ_TOOLS = new Set([
  "read_file", "view_file", "view_file_outline", "view_code_item", "view_content_chunk", "read_notebook",
  "list_directory", "list_dir", "find", "find_by_name", "grep_search", "code_search", "find_all_references", "glob", "search",
]);
// Directory-listing / search tools only reveal names (search returns matching lines, same as grep).
const META_READ_TOOLS = new Set(["list_directory", "list_dir", "find", "find_by_name", "glob", "grep_search", "code_search", "find_all_references", "search"]);

export const WRITE_TOOLS = new Set([
  "edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "edit_notebook", "file_change",
]);

// Built-in tools with no local side effects (UI, planning, status, public search, read-only browser state).
export const META_SAFE_TOOLS = new Set([
  "update_steps", "update_focus", "task_boundary", "notify_user", "ask_question", "suggested_responses", "read_terminal",
  "command_status", "wait", "list_resources", "read_resource", "search_web", "tool_search", "trajectory_search",
  "retrieve_memory", "list_browser_pages", "read_browser_page", "capture_browser_screenshot", "capture_browser_console_logs",
  "browser_get_dom", "browser_list_network_requests", "browser_get_network_request", "browser_scroll", "browser_scroll_up",
  "browser_scroll_down", "browser_resize_window", "browser_refresh_page", "browser_move_mouse", "browser_mouse_wheel",
  "checkpoint", "finish", "read_board", "swarm_wait", "list_plugin_accounts", "search_marketplace", "invoke_subagent",
  "propose_code", "lint_diff", "generate_image", "git_commit", "compile_applet", "lint_applet", "blaze_build_targets",
  "blaze_test_targets", "restart_dev_server", "critique", "findings", "knowledge_artifacts",
]);

const URL_TOOLS = new Set(["read_url_content", "open_browser_url"]);
const SSRF_RE = /^(?:[a-z]+:\/\/)?(?:[^/@\s]*@)?(?:\[?fd00:ec2::254\]?|169\.254\.169\.254|169\.254\.170\.2|100\.100\.100\.200|metadata\.google\.internal|metadata\.goog)(?:[:/]|$)/i;

const PATH_KEYS = [
  "Path", "path", "AbsolutePath", "TargetFile", "file_path", "FilePath", "SearchPath", "DirectoryPath", "SearchDirectory",
  "TargetPath", "Directory", "Dir", "Source", "SourcePath", "Destination", "DestinationPath", "NewPath", "OldPath", "Cwd", "File",
];
const PATH_ARRAY_KEYS = ["Paths", "paths", "Files", "files", "Targets"];
// Keys that carry file content / prose, never paths.
const CONTENT_KEYS = new Set([
  "content", "codecontent", "replacement", "target", "targetcontent", "replacementcontent", "instruction", "description",
  "query", "pattern", "includes", "excludes", "commandline", "command", "text", "message", "summary", "toolsummary", "steps",
  "title", "body", "code", "diff", "patch", "prompt", "question", "answer", "markdown", "explanation", "chunks",
]);

function looksLikePath(s) {
  return typeof s === "string" && s.length > 0 && s.length < 4096 && !/\n/.test(s) && (/^(?:[a-z]:[\\/]|[\\/]{1,2}[^\s]|~[\\/]?|\.{1,2}[\\/])/i.test(s) || /^file:\/\//i.test(s));
}

export function collectPaths(args) {
  const out = [];
  const seen = new Set();
  const push = (v) => {
    let s = String(v);
    if (/^file:\/\//i.test(s)) {
      try { s = decodeURIComponent(new URL(s).pathname); if (/^\/[a-z]:\//i.test(s)) s = s.slice(1); } catch {}
    }
    if (!seen.has(s)) { seen.add(s); out.push(s); }
  };
  if (!args || typeof args !== "object") return out;
  for (const k of PATH_KEYS) if (typeof args[k] === "string" && args[k]) push(args[k]);
  for (const k of PATH_ARRAY_KEYS) if (Array.isArray(args[k])) for (const v of args[k]) if (typeof v === "string" && v) push(v);
  // Safety net: any other string argument that looks like an absolute/home/relative path.
  for (const [k, v] of Object.entries(args)) {
    if (CONTENT_KEYS.has(k.toLowerCase()) || PATH_KEYS.includes(k) || PATH_ARRAY_KEYS.includes(k)) continue;
    if (looksLikePath(v)) push(v);
  }
  return out;
}

function classifyPaths(paths, access, ctx) {
  let r = approve(`${access} paths ok`);
  for (const p of paths) {
    const res = classifyPathAccess(p, access, ctx);
    const v = res.verdict === "deny" ? deny(`Blocked ${access} of ${res.reason}`) : res.verdict === "grey" ? grey(res.reason) : approve(res.reason);
    if (v.verdict === "deny") return v;
    r = worst(r, v);
  }
  return r;
}

/**
 * @param {object} payload  agy PreToolUse payload
 * @param {object} env      { ctx, dialect, rules }
 */
export function classifyToolCall(payload, env) {
  const { ctx } = env;
  const tc = payload?.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : {};
  const name = String(tc.name || payload?.toolName || payload?.tool_name || "").toLowerCase();
  const args = tc.args && typeof tc.args === "object" ? tc.args : (payload?.toolInput || payload?.args || {});

  // URL-bearing args on any tool: SSRF is L0 everywhere.
  for (const k of ["Url", "url", "Uri", "uri", "URL"]) {
    if (typeof args?.[k] === "string" && SSRF_RE.test(args[k].trim())) return deny("Blocked cloud metadata endpoint (SSRF)");
  }

  if (name === "run_command" || name === "shell_exec") {
    const cmd = typeof args.CommandLine === "string" ? args.CommandLine : typeof args.command === "string" ? args.command : null;
    if (cmd === null) return grey("run_command without CommandLine");
    let cwdBase = ctx.cwd;
    const cwdArg = args.Cwd || args.cwd;
    if (typeof cwdArg === "string" && cwdArg) {
      const c = classifyPathAccess(cwdArg, "meta", ctx);
      if (c.verdict !== "approve") return grey(`command cwd ${c.reason}`);
      cwdBase = c.abs;
    }
    return classifyCommand(cmd, { ctx, dialect: env.dialect, rules: env.rules, base: cwdBase });
  }
  if (name === "send_command_input") return grey("input to a running process");

  const paths = collectPaths(args);
  if (paths.some((p) => isUncOrDevicePath(p))) return grey("UNC/device path");

  if (READ_TOOLS.has(name)) {
    return classifyPaths(paths, META_READ_TOOLS.has(name) ? "meta" : "read", ctx);
  }
  if (WRITE_TOOLS.has(name)) {
    if (paths.length === 0) return grey(`${name} without a target path`);
    return classifyPaths(paths, "write", ctx);
  }
  if (name === "delete_directory" || name === "delete_file") {
    if (paths.length === 0) return grey(`${name} without a target path`);
    return classifyPaths(paths, "delete", ctx);
  }
  if (name === "move") {
    if (paths.length === 0) return grey("move without paths");
    return classifyPaths(paths, "write", ctx);
  }
  if (URL_TOOLS.has(name)) return approve(`${name} (read-only fetch)`);
  if (META_SAFE_TOOLS.has(name)) {
    if (paths.length > 0) return classifyPaths(paths, "meta", ctx);
    return approve(`built-in ${name}`);
  }
  if (name === "manage_task" || name === "manage_subagents") {
    const action = String(args?.Action ?? args?.action ?? "").toLowerCase();
    return action === "list" || action === "status" ? approve(`${name}(${action})`) : grey(`${name}(${action || "?"})`);
  }
  if (/^browser_/.test(name) || name === "click_browser_pixel" || name === "execute_browser_javascript") return grey(`browser interaction (${name})`);
  if (name === "mcp_tool" || /^mcp[_:]/.test(name)) return grey(`MCP tool call`);
  return grey(`tool '${name || "?"}' is not on the L1 whitelist`);
}
