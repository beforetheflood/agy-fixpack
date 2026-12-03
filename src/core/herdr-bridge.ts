import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { HerdrPane } from "../shared/types.ts";

export type HerdrBridgeMode = "auto" | "herdr-socket" | "hc-cli";

export interface HerdrBridge {
  readonly mode: "herdr-socket" | "hc-cli" | "custom";
  listPanes(): Promise<HerdrPane[]>;
  sendPrompt(paneId: string, text: string): Promise<void>;
  sendCommand(paneId: string, command: string): Promise<void>;
  /** Optional visible-screen reader (`hc read --lines 0 <pane>`) for unsent input-draft protection. */
  readScreen?(paneId: string): Promise<string | null>;
  /** Ends a pane's program and removes the finished pane (`hc kill` + `hc rm`). */
  endPane?(paneId: string): Promise<void>;
}

const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const KNOWN_EMPTY_INPUT_PLACEHOLDER_RE =
  /^(?:ask anything|ask a question|ask antigravity|type a message|type your message|send a message|message antigravity|enter a prompt|enter message|what can i help|type \/help|press enter|\? for shortcuts|write a prompt|follow[- ]?up)[\s.,!?:…/()\-]*$/i;

/**
 * True while agy shows its model-turn spinner (`⣷  Working...`) above the input box. Measured on agy 1.5.23: the
 * spinner is shown while the model is called or a foreground step runs, and is gone while agy only waits for a
 * background task (herdr still reports `working` then, with `tasks:N` in agy's footer).
 */
export function hasModelTurnSpinner(screenText: string | null | undefined): boolean {
  if (!screenText || typeof screenText !== "string") return false;
  const lines = screenText
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r/g, "")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .slice(-16);
  return lines.some((l) => /^\s*[⠀-⣿]\s+\S/.test(l));
}

/**
 * Inspects the visible terminal screen of an `agy` pane (e.g. from `hc read --lines 0 <pane>`)
 * and returns `true` when the active bottom prompt box contains unsent user draft text.
 * Prevents keepalive pings or `/compact` from concatenating onto or destroying user drafts.
 */
export function hasPendingPromptDraft(screenText: string | null | undefined): boolean {
  if (!screenText || typeof screenText !== "string") return false;
  const plain = screenText.replace(ANSI_ESCAPE_RE, "").replace(/\r/g, "");
  const nonEmptyLines = plain
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length === 0) return false;

  // Inspect only the bottom region where agy renders its active input box + statusLine + footer
  const bottom = nonEmptyLines.slice(-12);
  for (let i = bottom.length - 1; i >= 0; i -= 1) {
    const line = bottom[i]!;
    const match = line.match(/^\s*(?:[│|]\s*)?[❯›>]\s*(.*?)\s*(?:[│|]\s*)?$/);
    if (!match) continue;
    const content = (match[1] ?? "")
      .replace(/[█▌▍▎▏▐▊▉]+/g, "")
      .trim();
    if (!content) return false;
    if (KNOWN_EMPTY_INPUT_PLACEHOLDER_RE.test(content)) return false;
    return true;
  }
  return false;
}

export interface CreateHerdrBridgeOptions {
  mode?: HerdrBridgeMode;
  hcBin?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  /** Optional externally supplied herdr bridge used by `herdr-socket` mode (embedding hosts, tests). */
  socketBridge?: HerdrBridge;
}

interface RawHcTerminal {
  address?: unknown;
  agent?: unknown;
  argv?: unknown;
  cwd?: unknown;
  state?: unknown;
  exit_code?: unknown;
  name?: unknown;
  title?: unknown;
  labels?: unknown;
  status?:
    | string
    | {
        app?: unknown;
        state?: unknown;
        kind?: unknown;
        msg?: unknown;
      }
    | null;
  foreground?: {
    pid?: unknown;
    name?: unknown;
    argv?: unknown;
    cwd?: unknown;
  } | null;
}

const DEFAULT_CLI_TIMEOUT_MS = 10_000;

function stripExecutableExt(raw: string): string {
  return basename(raw).replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, "").toLowerCase();
}

/**
 * Maps a reported app/agent/executable name to a canonical coding-agent identifier.
 * Plain shells (`sh`, `bash`, `zsh`, `powershell.exe`, `pwsh`, `cmd.exe`, etc.) strictly return `null`.
 */
function normalizeKnownAgent(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const base = stripExecutableExt(trimmed);
  if (base === "antigravity" || base === "agy") return "agy";
  if (base === "claude" || base === "claude-code") return "claude";
  if (base === "codex" || base === "openai-codex") return "codex";
  if (base === "opencode") return "opencode";
  if (base === "pi") return "pi";
  if (base === "copilot") return "copilot";
  return null;
}

function detectHcTerminalAgent(term: RawHcTerminal): string | null {
  // Real `hc ls --json` emits top-level `agent` (e.g. "antigravity", "claude", "sh", "powershell.exe")
  // When hc reports what runs now, trust only that: a kept terminal whose agy exited and got a replacement shell still
  // carries the original `agy` argv and labels, and treating it as agy would type keepalive pings into that shell.
  if (typeof term.agent === "string" && term.agent.trim()) return normalizeKnownAgent(term.agent);

  if (term.status && typeof term.status === "object") {
    const fromStatus = normalizeKnownAgent(term.status.app);
    if (fromStatus) return fromStatus;
  }

  const fg = term.foreground;
  if (fg) {
    const fromFgName = normalizeKnownAgent(fg.name);
    if (fromFgName) return fromFgName;
    if (Array.isArray(fg.argv)) {
      for (const word of fg.argv.slice(0, 3)) {
        const hit = normalizeKnownAgent(word);
        if (hit) return hit;
      }
    }
  }

  if (Array.isArray(term.argv)) {
    for (const word of term.argv.slice(0, 3)) {
      const hit = normalizeKnownAgent(word);
      if (hit) return hit;
    }
  }

  if (term.labels && typeof term.labels === "object" && !Array.isArray(term.labels)) {
    const labels = term.labels as Record<string, unknown>;
    const labelAgent = normalizeKnownAgent(labels["herdr.agent"] ?? labels["agent"]);
    if (labelAgent) return labelAgent;
  }

  return null;
}

function mapStatusStateWord(rawState: string): HerdrPane["agent_status"] {
  const state = rawState.trim().toLowerCase();
  if (state === "idle" || state === "ready" || state === "waiting") return "idle";
  if (state === "done" || state === "completed" || state === "finished") return "done";
  if (state === "working" || state === "running" || state === "busy" || state === "thinking") return "working";
  if (state === "blocked" || state === "permission" || state === "question" || state === "auth") return "blocked";
  return "unknown";
}

function mapHcTerminalStatus(status: RawHcTerminal["status"]): HerdrPane["agent_status"] {
  if (!status) return "unknown";
  // Real `hc ls --json` emits string status ("blocked" | "idle" | "working" | "done")
  if (typeof status === "string") {
    return mapStatusStateWord(status);
  }
  if (typeof status !== "object") return "unknown";
  const app = typeof status.app === "string" ? status.app.trim().toLowerCase() : "";
  const state = typeof status.state === "string" ? status.state.trim().toLowerCase() : "";
  const kind = typeof status.kind === "string" ? status.kind.trim().toLowerCase() : "";
  const msg = typeof status.msg === "string" ? status.msg.trim() : "";

  // Antigravity "Approve plan" review holds no modal blocker and accepts normal input
  if (app === "antigravity" && state === "blocked" && kind === "permission" && msg === "Approve plan") {
    return "done";
  }
  return mapStatusStateWord(state);
}

/**
 * Parses `hc ls --json` output into `HerdrPane` records.
 * Skips remote machine terminals (`machine/t7`) and finished/exited terminals.
 */
export function parseHcTerminalsToPanes(rawJson: string): HerdrPane[] {
  const trimmed = rawJson.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const rawList: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { terminals?: unknown }).terminals)
      ? ((parsed as { terminals: unknown[] }).terminals)
      : [];

  const panes: HerdrPane[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const term = item as RawHcTerminal;
    const address = typeof term.address === "string" ? term.address.trim() : "";
    if (!address) continue;
    // Only manage local machine terminals (skip remote `vps/t14`)
    if (address.includes("/")) continue;

    const termState = typeof term.state === "string" ? term.state.toLowerCase() : "";
    if (termState === "finished" || termState === "exited" || termState === "dead") continue;
    if (typeof term.exit_code === "number") continue;

    const labels =
      term.labels && typeof term.labels === "object" && !Array.isArray(term.labels)
        ? (term.labels as Record<string, unknown>)
        : {};
    const cwd = typeof term.cwd === "string" ? term.cwd : "";
    const fgCwd = typeof term.foreground?.cwd === "string" && term.foreground.cwd ? term.foreground.cwd : cwd;
    const title =
      (typeof term.title === "string" && term.title.trim()) ||
      (typeof term.name === "string" && term.name.trim()) ||
      address;

    const agent = detectHcTerminalAgent(term);
    const agentStatus = mapHcTerminalStatus(term.status);

    panes.push({
      pane_id: address,
      workspace_id: typeof labels["herdr.space"] === "string" ? labels["herdr.space"] : "hc-default",
      tab_id: typeof labels["herdr.tab"] === "string" ? labels["herdr.tab"] : address,
      title,
      cwd,
      foreground_cwd: fgCwd,
      agent,
      agent_status: agentStatus,
    });
  }

  return panes;
}

/**
 * Resolves the `hc` / `herdr-core` CLI executable across Windows, Linux, and macOS,
 * checking explicit path, `AGY_FIXPACK_HC_BIN` / `HC_BIN`, `PATH`, and standard user-space install locations.
 */
export function resolveHcBinary(
  preferred?: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const candidates: string[] = [];
  if (preferred && preferred.trim()) candidates.push(preferred.trim());
  if (env["AGY_FIXPACK_HC_BIN"]) candidates.push(env["AGY_FIXPACK_HC_BIN"]);
  if (env["HC_BIN"]) candidates.push(env["HC_BIN"]);

  for (const c of candidates) {
    if (existsSync(c)) return c;
    const found = Bun.which(c, { PATH: env["PATH"] ?? "" });
    if (found) return found;
  }

  const fromPath =
    Bun.which("hc", { PATH: env["PATH"] ?? "" }) ??
    Bun.which("herdr-core", { PATH: env["PATH"] ?? "" });
  if (fromPath) return fromPath;

  const home = env["HOME"] || env["USERPROFILE"] || homedir();
  const fallbackPaths =
    platform === "win32"
      ? [
          join(env["LOCALAPPDATA"] || join(home, "AppData", "Local"), "Programs", "herdr-core", "hc.exe"),
          join(env["LOCALAPPDATA"] || join(home, "AppData", "Local"), "Programs", "herdr-core", "herdr-core.exe"),
          join(home, ".local", "bin", "hc.exe"),
          join(home, ".local", "bin", "herdr-core.exe"),
        ]
      : [
          join(home, ".local", "bin", "hc"),
          join(home, ".local", "bin", "herdr-core"),
          "/opt/homebrew/bin/hc",
          "/usr/local/bin/hc",
        ];

  for (const p of fallbackPaths) {
    if (existsSync(p)) return p;
  }
  return null;
}

async function execHcCli(
  hcBin: string,
  args: string[],
  timeoutMs: number,
  env?: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const mergedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env ?? process.env)) {
    if (v !== undefined) mergedEnv[k] = v;
  }
  const proc = Bun.spawn([hcBin, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: mergedEnv,
    windowsHide: true, // the daemon has no console on Windows: without this every hc call flashes a terminal
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {}
  }, timeoutMs);

  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(`hc ${args[0] ?? ""} timed out after ${timeoutMs}ms`);
    }
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

export function createHcCliBridge(options: {
  hcBin: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}): HerdrBridge {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const sendViaHc = async (paneId: string, text: string): Promise<void> => {
    const sanitized = text.replace(/[\r\n]+/g, " ").trim();
    if (!sanitized) return;
    // Deliberately omit `--force`: hc send refuses to clobber a blocked dialog or active user draft
    const res = await execHcCli(options.hcBin, ["send", "--json", paneId, sanitized], timeoutMs, options.env);
    if (res.code !== 0) {
      throw new Error(`hc send failed for ${paneId} (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  };

  return {
    mode: "hc-cli",
    async listPanes(): Promise<HerdrPane[]> {
      const res = await execHcCli(options.hcBin, ["ls", "--json"], timeoutMs, options.env);
      if (res.code !== 0) {
        throw new Error(`hc ls --json failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
      }
      return parseHcTerminalsToPanes(res.stdout);
    },
    sendPrompt: sendViaHc,
    sendCommand: sendViaHc,
    async readScreen(paneId: string): Promise<string | null> {
      try {
        const res = await execHcCli(options.hcBin, ["read", "--lines", "0", paneId], timeoutMs, options.env);
        if (res.code !== 0) return null;
        return res.stdout;
      } catch {
        return null;
      }
    },
    async endPane(paneId: string): Promise<void> {
      await execHcCli(options.hcBin, ["kill", paneId], timeoutMs, options.env).catch(() => null);
      for (let i = 0; i < 20; i += 1) {
        const res = await execHcCli(options.hcBin, ["rm", paneId], timeoutMs, options.env).catch(() => null);
        if (res && res.code === 0) return;
        await Bun.sleep(250);
      }
    },
  };
}

/**
 * Bridge factory: the `hc` CLI bridge, or an injected `socketBridge` when one is supplied.
 */
export function createHerdrBridge(options: CreateHerdrBridgeOptions = {}): HerdrBridge {
  const mode = options.mode ?? "auto";
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;

  if (mode === "herdr-socket") {
    if (!options.socketBridge) {
      throw new Error("herdr-socket mode requires an injected socketBridge.");
    }
    return options.socketBridge;
  }

  const resolvedHc = resolveHcBinary(options.hcBin, options.env);
  if (mode === "hc-cli" || (mode === "auto" && (options.hcBin || !options.socketBridge))) {
    if (!resolvedHc) {
      throw new Error(
        options.hcBin
          ? `Specified hc binary not found: ${options.hcBin}`
          : "hc (herdr-core) binary not found on PATH or standard install directories.",
      );
    }
    return createHcCliBridge({ hcBin: resolvedHc, timeoutMs, env: options.env });
  }

  // Auto mode with an injected socketBridge: prefer socketBridge, falling back to hc CLI seamlessly
  const socketBridge = options.socketBridge!;
  const hcBridge = resolvedHc ? createHcCliBridge({ hcBin: resolvedHc, timeoutMs, env: options.env }) : null;
  let active: HerdrBridge = socketBridge;

  return {
    get mode(): "herdr-socket" | "hc-cli" | "custom" {
      return active.mode;
    },
    async listPanes(): Promise<HerdrPane[]> {
      try {
        return await active.listPanes();
      } catch (primaryErr) {
        const fallback = active === socketBridge ? hcBridge : socketBridge;
        if (!fallback) throw primaryErr;
        try {
          const panes = await fallback.listPanes();
          active = fallback;
          return panes;
        } catch {
          throw primaryErr;
        }
      }
    },
    async sendPrompt(paneId: string, text: string): Promise<void> {
      return active.sendPrompt(paneId, text);
    },
    async sendCommand(paneId: string, command: string): Promise<void> {
      return active.sendCommand(paneId, command);
    },
    async readScreen(paneId: string): Promise<string | null> {
      if (active.readScreen) return active.readScreen(paneId);
      if (hcBridge?.readScreen) return hcBridge.readScreen(paneId);
      return null;
    },
    async endPane(paneId: string): Promise<void> {
      if (active.endPane) return active.endPane(paneId);
      if (hcBridge?.endPane) return hcBridge.endPane(paneId);
    },
  };
}
