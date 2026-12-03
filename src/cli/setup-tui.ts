// Full-screen zero-dependency GUI-like ANSI TUI configurator for `agy-fixpack setup`.
// Supports Windows Terminal, PowerShell, macOS Terminal, and Linux xterm with CJK-safe box alignment.

import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import { join } from "node:path";
import {
  clampContextCap,
  CONTEXT_CAP_MAX_TOKENS,
  CONTEXT_CAP_MIN_TOKENS,
  type AgyFixpackConfig,
  type AutoApproveJudgeFallback,
  type ModuleDChoice,
  type ModuleSelections,
  type RulesTargetChoice,
  type StatusLinePreset,
} from "../shared/types.ts";
import { getAgyFixpackState } from "../core/state.ts";
import { tr, type CliLang } from "./i18n.ts";
import {
  applyModuleSelections,
  describeDaemonRestart,
  getEffectiveSelections,
  PRESET_SELECTIONS,
  readInstalledManifest,
  uninstallAll,
} from "./installer.ts";

export type TuiTabId = "tier1" | "permissions" | "tier2";
export type TuiPresetId = "unattended" | "tier1-only" | "minimal";

export interface TuiContext {
  home?: string;
  projectDir: string;
  stateDir?: string;
  shimDir?: string;
}

export interface TuiItemOption {
  value: string;
  labelEn: string;
  labelZh: string;
}

export interface TuiFieldDef {
  id: string;
  tab: TuiTabId;
  groupEn: string;
  groupZh: string;
  labelEn: string;
  labelZh: string;
  descEn: string;
  descZh: string;
  kind: "bool" | "select" | "number" | "text";
  options?: TuiItemOption[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  placeholder?: string;
  getValue: (state: TuiState) => string | number | boolean;
  setValue: (state: TuiState, val: string | number | boolean) => string | null;
  /**
   * Options depend on each other. Returns why this field currently has no effect (or a conflict to fix), or null.
   * The row is dimmed and the reason is shown with its description; the value can still be edited.
   */
  inactiveWhen?: (state: TuiState) => { en: string; zh: string } | null;
  /** Bool fields only: notice shown in the status line when the user switches the field on. */
  enableWarningEn?: string;
  enableWarningZh?: string;
}

export interface TuiState {
  lang: CliLang;
  tab: TuiTabId;
  cursorByTab: Record<TuiTabId, number>;
  scrollByTab: Record<TuiTabId, number>;
  selections: ModuleSelections;
  config: AgyFixpackConfig;
  sessionBinding: boolean;
  outputCapBytes: number;
  presetIdx: number;
  dirty: boolean;
  mode: "browse" | "edit" | "confirm-uninstall" | "confirm-quit";
  editBuffer: string;
  editError: string | null;
  toast: { kind: "info" | "ok" | "warn" | "err"; text: string } | null;
  ctx: TuiContext;
}

const TABS: Array<{ id: TuiTabId; num: string; labelEn: string; labelZh: string }> = [
  { id: "tier1", num: "1", labelEn: "Tier 1 - Native CLI", labelZh: "Tier 1 - 原生 CLI" },
  { id: "permissions", num: "2", labelEn: "Permissions & Judge", labelZh: "权限 & LLM 裁判" },
  { id: "tier2", num: "3", labelEn: "Tier 2 - Compaction", labelZh: "Tier 2 - 压缩保活" },
];

const PRESET_ORDER: TuiPresetId[] = ["unattended", "tier1-only", "minimal"];

// ── ANSI helpers & CJK-safe width math ──────────────────────────────────────

const ESC = "\x1b[";
const C = {
  reset: `${ESC}0m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  cyan: `${ESC}36m`,
  brightCyan: `${ESC}96m`,
  green: `${ESC}32m`,
  brightGreen: `${ESC}92m`,
  yellow: `${ESC}33m`,
  red: `${ESC}31m`,
  magenta: `${ESC}35m`,
  gray: `${ESC}90m`,
  white: `${ESC}97m`,
  bgBlue: `${ESC}44m`,
  bgCyan: `${ESC}46m`,
  bgGray: `${ESC}100m`,
  black: `${ESC}30m`,
};

const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(str: string): string {
  return str.replace(ANSI_RE, "");
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff)
  );
}

export function displayWidth(str: string): number {
  const plain = stripAnsi(str);
  let w = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    w += isWideCodePoint(cp) ? 2 : 1;
  }
  return w;
}

export function truncatePlain(str: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (displayWidth(str) <= maxWidth) return str;
  if (maxWidth <= 3) return ".".repeat(maxWidth);
  let out = "";
  let w = 0;
  const target = maxWidth - 3;
  for (const ch of str) {
    const cw = isWideCodePoint(ch.codePointAt(0) ?? 0) ? 2 : 1;
    if (w + cw > target) break;
    out += ch;
    w += cw;
  }
  return `${out}...`;
}

export function truncateAnsi(str: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (displayWidth(str) <= maxWidth) return str;
  let out = "";
  let w = 0;
  let i = 0;
  let sawAnsi = false;
  while (i < str.length) {
    if (str[i] === "\x1b" && str[i + 1] === "[") {
      const end = str.indexOf("m", i);
      if (end > i) {
        out += str.slice(i, end + 1);
        sawAnsi = true;
        i = end + 1;
        continue;
      }
    }
    const cp = str.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const cw = isWideCodePoint(cp) ? 2 : 1;
    if (w + cw > maxWidth) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return sawAnsi ? `${out}${C.reset}` : out;
}

export function padAnsi(str: string, width: number): string {
  const clamped = displayWidth(str) > width ? truncateAnsi(str, width) : str;
  const w = displayWidth(clamped);
  if (w >= width) return clamped;
  return clamped + " ".repeat(width - w);
}

function wrapText(text: string, maxWidth: number): string[] {
  if (maxWidth <= 4) return [truncatePlain(text, Math.max(1, maxWidth))];
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    let w = 0;
    for (const ch of para) {
      const cw = isWideCodePoint(ch.codePointAt(0) ?? 0) ? 2 : 1;
      if (w + cw > maxWidth && line.length > 0) {
        lines.push(line);
        line = ch === " " ? "" : ch;
        w = ch === " " ? 0 : cw;
      } else {
        line += ch;
        w += cw;
      }
    }
    if (line.length > 0 || para.length === 0) lines.push(line);
  }
  return lines;
}

// ── Field definitions ──────────────────────────────────────────────────────

function rulesAreDisabled(sel: ModuleSelections): boolean {
  const c = sel.moduleC;
  return !c.fastIo && !c.unattendedDiscipline && c.narrateProgress === false;
}

export const TUI_FIELDS: TuiFieldDef[] = [
  // ── Tab 1: Tier 1 Native CLI ──────────────────────────────────────────────
  {
    id: "statusline.enabled",
    tab: "tier1",
    groupEn: "StatusLine HUD",
    groupZh: "状态栏 HUD",
    labelEn: "Enable StatusLine HUD",
    labelZh: "启用自适应状态栏 HUD",
    descEn: "Renders model, custom context cap bar, cache hit %, quota, and daily spend in native agy CLI.",
    descZh: "在原生 agy CLI 底部实时展示模型、自定义上下文上限进度条、缓存命中率、额度与当日统计。",
    kind: "bool",
    getValue: (s) => s.selections.statusline?.enabled !== false,
    setValue: (s, v) => {
      const sl = s.selections.statusline ?? { enabled: true, preset: "balanced", stackWithDefault: false };
      sl.enabled = Boolean(v);
      s.selections.statusline = sl;
      s.config.statusline.enabled = sl.enabled;
      return null;
    },
  },
  {
    id: "statusline.preset",
    inactiveWhen: (st) => needStatusline(st),
    tab: "tier1",
    groupEn: "StatusLine HUD",
    groupZh: "状态栏 HUD",
    labelEn: "HUD Style Preset",
    labelZh: "状态栏样式预设",
    descEn: "compact = 1-line minimal; balanced = 2-line default; full = rich telemetry + TPS + daily breakdown.",
    descZh: "compact = 极简单行；balanced = 默认双行均衡；full = 完整遥测 + TPS 速率 + 当日明细。",
    kind: "select",
    options: [
      { value: "compact", labelEn: "compact", labelZh: "compact (紧凑)" },
      { value: "balanced", labelEn: "balanced", labelZh: "balanced (均衡)" },
      { value: "full", labelEn: "full", labelZh: "full (完整)" },
    ],
    getValue: (s) => s.selections.statusline?.preset ?? s.config.statusline.preset,
    setValue: (s, v) => {
      const preset = String(v) as StatusLinePreset;
      const sl = s.selections.statusline ?? { enabled: true, preset: "balanced", stackWithDefault: false };
      sl.preset = preset;
      s.selections.statusline = sl;
      s.config.statusline.preset = preset;
      return null;
    },
  },
  {
    id: "statusline.showQuota",
    inactiveWhen: (st) => needStatusline(st),
    tab: "tier1",
    groupEn: "StatusLine HUD",
    groupZh: "状态栏 HUD",
    labelEn: "Show Quota Buckets",
    labelZh: "显示配额余额",
    descEn: "Display live 5h / weekly / 24h remaining quota buckets and reset timers in the HUD.",
    descZh: "在状态栏中显示 5h / 周额度 / 24h 剩余配额与重置倒计时。",
    kind: "bool",
    getValue: (s) => s.config.statusline.showQuota !== false,
    setValue: (s, v) => {
      s.config.statusline.showQuota = Boolean(v);
      return null;
    },
  },
  {
    id: "statusline.stackWithDefault",
    inactiveWhen: (st) => needStatusline(st),
    tab: "tier1",
    groupEn: "StatusLine HUD",
    groupZh: "状态栏 HUD",
    labelEn: "Stack With Native Bar",
    labelZh: "叠加原生默认状态栏",
    descEn: "Keep Antigravity's built-in status line visible alongside the agy-fixpack HUD.",
    descZh: "开启后同时保留 agy 原生默认状态栏与 agy-fixpack 状态栏。",
    kind: "bool",
    getValue: (s) => Boolean(s.selections.statusline?.stackWithDefault ?? s.config.statusline.stackWithDefault),
    setValue: (s, v) => {
      const sl = s.selections.statusline ?? { enabled: true, preset: "balanced", stackWithDefault: false };
      sl.stackWithDefault = Boolean(v);
      s.selections.statusline = sl;
      s.config.statusline.stackWithDefault = sl.stackWithDefault;
      return null;
    },
  },
  {
    id: "outputFilter.enabled",
    tab: "tier1",
    groupEn: "Output Filter",
    groupZh: "命令输出精简",
    labelEn: "Enable Output Filter",
    labelZh: "启用命令输出过滤",
    descEn: "Trims noisy test/build/diff stdout to <= capBytes while keeping fatal lines and real exit codes (0 Turn-0 tokens).",
    descZh: "自动精简测试/构建/日志等大输出至上限字节内，完整保留报错尾行与真实退出码（不增加任何工具定义，不占用开场提示词）。",
    kind: "bool",
    getValue: (s) => s.selections.moduleB === "builtin-output-cap",
    setValue: (s, v) => {
      s.selections.moduleB = Boolean(v) ? "builtin-output-cap" : "none";
      return null;
    },
  },
  {
    id: "outputFilter.capBytes",
    inactiveWhen: (st) => needOutputFilter(st),
    tab: "tier1",
    groupEn: "Output Filter",
    groupZh: "命令输出精简",
    labelEn: "Output Cap (bytes)",
    labelZh: "输出上限 (字节)",
    descEn: "Maximum UTF-8 bytes returned to the model per filtered command (512 - 65536, default 7900 avoids agy 8KB spill).",
    descZh: "单条命令回传给模型的最大 UTF-8 字节数（512 - 65536，默认 7900 以避免触发 agy 8KB 落盘截断）。",
    kind: "number",
    min: 512,
    max: 65536,
    step: 500,
    unit: "B",
    getValue: (s) => s.outputCapBytes,
    setValue: (s, v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 512 || n > 65536) return "Range: 512 - 65536";
      s.outputCapBytes = Math.floor(n);
      return null;
    },
  },
  {
    id: "outputFilter.wrapBuildCommands",
    inactiveWhen: (st) => needOutputFilter(st),
    tab: "tier1",
    groupEn: "Output Filter",
    groupZh: "命令输出精简",
    labelEn: "Also Filter Build/Test Commands",
    labelZh: "也过滤构建/测试命令",
    descEn:
      "Off by default; the filter then only handles search and status commands (rg, grep, fd, tree, git log, docker ps, kubectl get). " +
      "When on, build, test and install commands (npm test, cargo build, pytest, make, eslint, ...) are filtered too. " +
      "Warning: they then run outside agy's terminal sandbox with your full user permissions, including code from the " +
      "repository (npm scripts, postinstall, build.rs, conftest.py, Makefiles). Only enable it for repositories you trust.",
    descZh:
      "默认关闭，此时过滤器只处理搜索和状态类命令（rg、grep、fd、tree、git log、docker ps、kubectl get）。" +
      "开启后，构建、测试和安装命令（npm test、cargo build、pytest、make、eslint 等）也会被过滤。" +
      "警告：这些命令会在 agy 的终端沙箱之外运行，拥有你的全部用户权限，其中也包括仓库里的代码" +
      "（npm scripts、postinstall、build.rs、conftest.py、Makefile）。只在你信任的仓库中开启。",
    kind: "bool",
    getValue: (s) => s.config.outputFilter.wrapBuildCommands === true,
    setValue: (s, v) => {
      s.config.outputFilter = { ...s.config.outputFilter, wrapBuildCommands: Boolean(v) };
      return null;
    },
    enableWarningEn: "Build/test/install commands will run outside agy's sandbox with your full permissions, repo code included. Trusted repos only.",
    enableWarningZh: "构建/测试/安装命令将在 agy 沙箱之外以你的全部权限运行（包括仓库代码）。只用于你信任的仓库。",
  },
  {
    id: "rules.target",
    tab: "tier1",
    groupEn: "Managed Rules",
    groupZh: "隔离规则注入",
    labelEn: "Rules Install Target",
    labelZh: "规则安装位置",
    descEn: "Where managed rules are written: global ~/.gemini/config/rules, project .agents/rules, or fenced AGENTS.md block.",
    descZh: "规则写入位置：全局 ~/.gemini/config/rules、项目 .agents/rules，或带隔离围栏的 AGENTS.md。",
    kind: "select",
    options: [
      { value: "global-rule", labelEn: "global-rule", labelZh: "全局规则 (~/.gemini)" },
      { value: "project-rule", labelEn: "project-rule", labelZh: "项目规则 (.agents)" },
      { value: "fenced-agents-md", labelEn: "fenced-agents-md", labelZh: "AGENTS.md 围栏块" },
    ],
    getValue: (s) => s.selections.moduleC.target,
    setValue: (s, v) => {
      s.selections.moduleC.target = String(v) as RulesTargetChoice;
      return null;
    },
  },
  {
    id: "rules.narrateProgress",
    tab: "tier1",
    groupEn: "Managed Rules",
    groupZh: "隔离规则注入",
    labelEn: "Concise Progress Narration",
    labelZh: "极简 1 行阶段播报",
    descEn: "Instructs Gemini to emit a brief 1-line plan/progress update across phases instead of silent 15-tool streaks (~35 tok).",
    descZh: "约束模型动手前 1 句话说明计划、每切换阶段或连续 3-4 步工具调用后输出 1 行进度（仅 ~35 token）。",
    kind: "bool",
    getValue: (s) => s.selections.moduleC.narrateProgress !== false,
    setValue: (s, v) => {
      s.selections.moduleC.narrateProgress = Boolean(v);
      return null;
    },
  },
  {
    id: "rules.fastIo",
    tab: "tier1",
    groupEn: "Managed Rules",
    groupZh: "隔离规则注入",
    labelEn: "Fast I/O & Subagent Search",
    labelZh: "高效 I/O 与多模态委派",
    descEn: "Encourages targeted rg/range reads and delegating noisy/multimodal exploration to built-in subagents.",
    descZh: "引导精准范围读取、高效搜索与将大噪音/多模态探索委派给内置子代理。",
    kind: "bool",
    getValue: (s) => s.selections.moduleC.fastIo,
    setValue: (s, v) => {
      s.selections.moduleC.fastIo = Boolean(v);
      return null;
    },
  },
  {
    id: "rules.unattendedDiscipline",
    tab: "tier1",
    groupEn: "Managed Rules",
    groupZh: "隔离规则注入",
    labelEn: "Verification & 3-Strike Rule",
    labelZh: "验证与三振根因纪律",
    descEn: "Requires evidence before completion claims and stops repetitive failing tool loops after 3 consecutive failures.",
    descZh: "要求完成前必须运行验证命令，连续失败 3 次强制停下排查根因。",
    kind: "bool",
    getValue: (s) => s.selections.moduleC.unattendedDiscipline,
    setValue: (s, v) => {
      s.selections.moduleC.unattendedDiscipline = Boolean(v);
      return null;
    },
  },
  {
    id: "guards.sessionBinding",
    tab: "tier1",
    groupEn: "Lifecycle Guards",
    groupZh: "生命周期守卫",
    labelEn: "SessionStart Binding Hook",
    labelZh: "会话绑定 Hook",
    descEn: "Atomically maps live agy sessionId & transcript_full.jsonl for Tier-2 compaction/keepalive and headless -p.",
    descZh: "在 SessionStart 时原子记录 sessionId 与转录路径，供状态栏与 Tier-2 压缩/保活精确绑定。",
    kind: "bool",
    getValue: (s) => s.sessionBinding,
    setValue: (s, v) => {
      s.sessionBinding = Boolean(v);
      return null;
    },
  },
  {
    id: "guards.stopTestGate",
    tab: "tier1",
    groupEn: "Lifecycle Guards",
    groupZh: "生命周期守卫",
    labelEn: "Stop Continuation Gate",
    labelZh: "Stop 退出测试门禁",
    descEn: "Optional Stop hook that prompts the agent to finish failing tests or TODOs before stopping (max 3 retries).",
    descZh: "可选 Stop 钩子：在任务仍留有失败测试或未完成项时拦截退出并提醒续跑（最多 3 次）。",
    kind: "bool",
    getValue: (s) => s.selections.moduleE.stopTestGate,
    setValue: (s, v) => {
      s.selections.moduleE.stopTestGate = Boolean(v);
      return null;
    },
  },

  // ── Tab 2: Permissions (L0-L3 Whitelist Escalation & L2 LLM Judge) ────────
  {
    id: "perms.mode",
    tab: "permissions",
    groupEn: "Permission Gate (L0-L3)",
    groupZh: "PreToolUse 权限门禁 (L0-L3)",
    labelEn: "Approval Strategy",
    labelZh: "权限审批策略",
    descEn: "smart (L0-L3) = L0 catastrophic deny + L1 safe whitelist + L2 optional LLM judge + L3 fallback (ask/deny); blacklist-only = L0 deny only; unchanged = native agy.",
    descZh: "smart (L0-L3) = L0 灾难硬拒 + L1 安全白名单直放 + L2 可选 LLM 裁判 + L3 兜底 (ask/deny)；blacklist-only = 仅 L0 黑名单；unchanged = 纯原生审批。",
    kind: "select",
    options: [
      { value: "smart-pretooluse-gate", labelEn: "smart (L0-L3)", labelZh: "smart (L0-L3 推荐)" },
      { value: "herdr-skip-perms-blacklist", labelEn: "blacklist-only", labelZh: "blacklist-only 仅黑名单" },
      { value: "unchanged", labelEn: "unchanged (off)", labelZh: "unchanged (原生默认)" },
    ],
    getValue: (s) => s.selections.moduleD,
    setValue: (s, v) => {
      s.selections.moduleD = String(v) as ModuleDChoice;
      return null;
    },
  },
  {
    id: "judge.enabled",
    inactiveWhen: (st) => needSmartGate(st),
    tab: "permissions",
    groupEn: "L2 Grey-Zone LLM Judge & L3 Fallback",
    groupZh: "L2 灰区 LLM 安全裁判与 L3 兜底 (可选)",
    labelEn: "Enable L2 LLM Judge",
    labelZh: "启用 L2 灰区 LLM 安全裁判",
    descEn: "Reasoning-blind & output-blind L2 classifier (fed user intent + recent tool history, zero tool outputs) extending the L1 whitelist; calls it does not approve go to the L3 fallback. L0 denies always apply.",
    descZh: "参考 Claude Code Auto Mode 的 L2 推理盲/输出盲裁判（仅传入用户意图 + 近期工具调用轨迹，不含输出）补充放行灰区；未放行的落入 L3 兜底，L0 拒绝始终生效。",
    kind: "bool",
    getValue: (s) => s.config.autoApproveJudge.enabled,
    setValue: (s, v) => {
      s.config.autoApproveJudge.enabled = Boolean(v);
      return null;
    },
  },
  {
    id: "judge.baseUrl",
    inactiveWhen: (st) => needJudge(st),
    tab: "permissions",
    groupEn: "L2 Grey-Zone LLM Judge & L3 Fallback",
    groupZh: "L2 灰区 LLM 安全裁判与 L3 兜底 (可选)",
    labelEn: "OpenAI-Compatible Base URL",
    labelZh: "OpenAI 兼容接口地址",
    descEn: "Endpoint host or /v1 base URL (e.g. http://127.0.0.1:8000/v1 or https://api.openai.com/v1).",
    descZh: "裁判模型网关地址，支持裸主机或 /v1 路径（如 http://127.0.0.1:8000/v1 或 https://api.openai.com/v1）。",
    kind: "text",
    placeholder: "https://api.openai.com/v1",
    getValue: (s) => s.config.autoApproveJudge.baseUrl,
    setValue: (s, v) => {
      const str = String(v).trim();
      if (str && !/^https?:\/\//i.test(str)) return "Must start with http:// or https://";
      s.config.autoApproveJudge.baseUrl = str;
      return null;
    },
  },
  {
    id: "judge.model",
    inactiveWhen: (st) => needJudge(st),
    tab: "permissions",
    groupEn: "L2 Grey-Zone LLM Judge & L3 Fallback",
    groupZh: "L2 灰区 LLM 安全裁判与 L3 兜底 (可选)",
    labelEn: "Judge Model Name",
    labelZh: "裁判模型名称",
    descEn: "Fast non-thinking model recommended for low latency (<2s), e.g. gpt-4.1-mini or local fast classifier.",
    descZh: "推荐使用低延迟非思考小模型（<2s），如 gpt-4.1-mini 或本地轻量安全模型。",
    kind: "text",
    placeholder: "gpt-4.1-mini",
    getValue: (s) => s.config.autoApproveJudge.model,
    setValue: (s, v) => {
      s.config.autoApproveJudge.model = String(v).trim();
      return null;
    },
  },
  {
    id: "judge.apiKeyEnv",
    inactiveWhen: (st) => needJudge(st),
    tab: "permissions",
    groupEn: "L2 Grey-Zone LLM Judge & L3 Fallback",
    groupZh: "L2 灰区 LLM 安全裁判与 L3 兜底 (可选)",
    labelEn: "API Key Env Variable",
    labelZh: "API Key 环境变量名",
    descEn: "Name of the env var holding the API key (the key itself is not written to disk). Leave empty for unauthenticated local gateways.",
    descZh: "存放密钥的环境变量名（密钥本身不会写入磁盘）。本地免鉴权网关可留空。",
    kind: "text",
    placeholder: "OPENAI_API_KEY (or empty)",
    getValue: (s) => s.config.autoApproveJudge.apiKeyEnv,
    setValue: (s, v) => {
      s.config.autoApproveJudge.apiKeyEnv = String(v).trim();
      return null;
    },
  },
  {
    id: "judge.reasoningEffort",
    inactiveWhen: (st) => needJudge(st),
    tab: "permissions",
    groupEn: "L2 Grey-Zone LLM Judge & L3 Fallback",
    groupZh: "L2 灰区 LLM 安全裁判与 L3 兜底 (可选)",
    labelEn: "Reasoning Effort",
    labelZh: "思考深度 (reasoning_effort)",
    descEn: "Keep `none` for fastest non-thinking classification; automatically retried without field if gateway rejects it.",
    descZh: "推荐保持 `none` 以获得最快非思考响应；若网关不支持该字段会自动无痛降级重试。",
    kind: "select",
    options: [
      { value: "none", labelEn: "none (fastest)", labelZh: "none (非思考最快)" },
      { value: "low", labelEn: "low", labelZh: "low" },
      { value: "medium", labelEn: "medium", labelZh: "medium" },
      { value: "high", labelEn: "high", labelZh: "high" },
    ],
    getValue: (s) => s.config.autoApproveJudge.reasoningEffort,
    setValue: (s, v) => {
      s.config.autoApproveJudge.reasoningEffort = String(v);
      return null;
    },
  },
  {
    id: "judge.fallback",
    inactiveWhen: (st) => needJudge(st),
    tab: "permissions",
    groupEn: "L2 Grey-Zone LLM Judge & L3 Fallback",
    groupZh: "L2 灰区 LLM 安全裁判与 L3 兜底 (可选)",
    labelEn: "L3 Fallback (After L2)",
    labelZh: "L3 兜底策略 (L2 未放行时)",
    descEn: "L3 fallback when L1 whitelist & L2 judge do not approve (or judge is off/errors): `ask` (native human approval) or `deny` (strict unattended block).",
    descZh: "L1 白名单与 L2 裁判未放行（或裁判关闭/超时/存疑）时的 L3 兜底：`ask`（交原生人工审批）或 `deny`（严格无人值守拦截）。",
    kind: "select",
    options: [
      { value: "ask", labelEn: "ask (native prompt)", labelZh: "ask (交原生确认)" },
      { value: "deny", labelEn: "deny (strict block)", labelZh: "deny (严格拦截)" },
    ],
    getValue: (s) => s.config.autoApproveJudge.fallback,
    setValue: (s, v) => {
      s.config.autoApproveJudge.fallback = String(v) as AutoApproveJudgeFallback;
      return null;
    },
  },
  {
    id: "judge.timeoutMs",
    inactiveWhen: (st) => needJudge(st),
    tab: "permissions",
    groupEn: "L2 Grey-Zone LLM Judge & L3 Fallback",
    groupZh: "L2 灰区 LLM 安全裁判与 L3 兜底 (可选)",
    labelEn: "Judge Timeout (ms)",
    labelZh: "裁判超时时间 (ms)",
    descEn: "HTTP request timeout in milliseconds (1000 - 30000, default 8000).",
    descZh: "裁判请求超时毫秒数（1000 - 30000，默认 8000）。",
    kind: "number",
    min: 1000,
    max: 30000,
    step: 1000,
    unit: "ms",
    getValue: (s) => s.config.autoApproveJudge.timeoutMs,
    setValue: (s, v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1000 || n > 30000) return "Range: 1000 - 30000";
      s.config.autoApproveJudge.timeoutMs = Math.floor(n);
      return null;
    },
  },
  {
    id: "judge.cacheTtlSec",
    inactiveWhen: (st) => needJudge(st),
    tab: "permissions",
    groupEn: "L2 Grey-Zone LLM Judge & L3 Fallback",
    groupZh: "L2 灰区 LLM 安全裁判与 L3 兜底 (可选)",
    labelEn: "Allow Cache TTL (sec)",
    labelZh: "放行缓存有效期 (秒)",
    descEn: "Caches low-risk allow verdicts scoped to (conversationId + cwd + tool + args + userIntent). 0 disables cache.",
    descZh: "缓存低风险放行结果（绑定会话+目录+工具+参数+用户意图），用户改指令立即失效；0 为关闭缓存。",
    kind: "number",
    min: 0,
    max: 86400,
    step: 60,
    unit: "s",
    getValue: (s) => s.config.autoApproveJudge.cacheTtlSec,
    setValue: (s, v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 86400) return "Range: 0 - 86400";
      s.config.autoApproveJudge.cacheTtlSec = Math.floor(n);
      return null;
    },
  },

  // ── Tab 3: Tier 2 Compaction, Keepalive & Runtime ─────────────────────────
  {
    id: "compaction.enabled",
    tab: "tier2",
    groupEn: "Context Compaction",
    groupZh: "上下文压缩",
    labelEn: "Custom Compaction Cap",
    labelZh: "自定义压缩上限",
    descEn: "agy compacts natively when the context reaches your cap (AGY_CLI_AUTO_COMPACT_OVERRIDE, set only on agy started through `agy-fixpack agy` or the shim). Same conversation, screen history kept. After every compaction (also `/compact` and agy's own) a hook adds git status, edited files and recent errors once.",
    descZh: "上下文达到上限时由 agy 原生压缩（AGY_CLI_AUTO_COMPACT_OVERRIDE，只设在经 `agy-fixpack agy` 或包装器启动的 agy 上）。会话不变，界面历史保留。每次压缩后（含 `/compact` 和 agy 自己的压缩），Hook 会补充一次 git 状态、改过的文件和近期报错。",
    kind: "bool",
    getValue: (s) => s.selections.moduleA.contextCompaction400k,
    setValue: (s, v) => {
      s.selections.moduleA.contextCompaction400k = Boolean(v);
      s.config.autoCompact = Boolean(v);
      return null;
    },
  },
  {
    id: "compaction.contextCap",
    inactiveWhen: (st) => needCompaction(st),
    tab: "tier2",
    groupEn: "Context Compaction",
    groupZh: "上下文压缩",
    labelEn: "Compaction Cap",
    labelZh: "压缩上限",
    descEn: `When agy compacts, and the status line bar ceiling (${CONTEXT_CAP_MIN_TOKENS.toLocaleString()} - ${CONTEXT_CAP_MAX_TOKENS.toLocaleString()}, default 400,000). Use ←/→ by 20k or Enter to type exact value.`,
    descZh: `agy 压缩的时机，也是状态栏进度条的上限（${CONTEXT_CAP_MIN_TOKENS.toLocaleString()} - ${CONTEXT_CAP_MAX_TOKENS.toLocaleString()}，默认 400,000）。支持 ←/→ 每次步进 20k 或回车手输精确值。`,
    kind: "number",
    min: CONTEXT_CAP_MIN_TOKENS,
    max: CONTEXT_CAP_MAX_TOKENS,
    step: 20_000,
    unit: "tok",
    getValue: (s) => s.config.contextCap,
    setValue: (s, v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < CONTEXT_CAP_MIN_TOKENS || n > CONTEXT_CAP_MAX_TOKENS) {
        return `Range: ${CONTEXT_CAP_MIN_TOKENS} - ${CONTEXT_CAP_MAX_TOKENS}`;
      }
      s.config.contextCap = clampContextCap(n);
      return null;
    },
  },
  {
    id: "keepalive.enabled",
    inactiveWhen: (st) => needBinding(st),
    tab: "tier2",
    groupEn: "Closed-Loop Cache Keepalive",
    groupZh: "闭环提示词缓存保活",
    labelEn: "Enable Cache Keepalive",
    labelZh: "启用闭环缓存保活",
    descEn: "Sends tiny cache-warming pings only when idle context >= ROI threshold; downgrades to 120s on miss and aborts on cold miss.",
    descZh: "仅在上下文达 ROI 门槛且空闲时发送极简保活心跳；失效自动降级 120s，再失即停不白烧额度。",
    kind: "bool",
    getValue: (s) => s.selections.moduleA.keepaliveCacheWarm,
    setValue: (s, v) => {
      s.selections.moduleA.keepaliveCacheWarm = Boolean(v);
      s.config.keepalive.enabled = Boolean(v);
      return null;
    },
  },
  {
    id: "keepalive.minTokensRoi",
    inactiveWhen: (st) => keepaliveRoi(st),
    tab: "tier2",
    groupEn: "Closed-Loop Cache Keepalive",
    groupZh: "闭环提示词缓存保活",
    labelEn: "ROI Min Context Tokens",
    labelZh: "保活 ROI 门槛 (tokens)",
    descEn: "Skip keepalive pings below this context size so small chats do not spend requests (default 120,000).",
    descZh: "低于该上下文大小时不发保活，避免小对话浪费请求（默认 120,000）。",
    kind: "number",
    min: 0,
    max: 400_000,
    step: 20_000,
    unit: "tok",
    getValue: (s) => s.config.keepalive.minTokensRoi,
    setValue: (s, v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 400_000) return "Range: 0 - 400000";
      s.config.keepalive.minTokensRoi = Math.floor(n);
      return null;
    },
  },
  {
    id: "keepalive.intervalSec",
    inactiveWhen: (st) => needKeepalive(st),
    tab: "tier2",
    groupEn: "Closed-Loop Cache Keepalive",
    groupZh: "闭环提示词缓存保活",
    labelEn: "Idle Ping Interval",
    labelZh: "空闲保活间隔 (秒)",
    descEn: "Default 195s uses model-aware cadence (Gemini 4 = 195s, Claude = 270s); any custom value overrides directly (30 - 600s).",
    descZh: "默认 195s 自动按模型适配（Gemini 4=195s，Claude=270s）；自定义值将直接生效（30 - 600s）。",
    kind: "number",
    min: 30,
    max: 600,
    step: 15,
    unit: "s",
    getValue: (s) => s.config.keepalive.intervalsSec[0] ?? 195,
    setValue: (s, v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 30 || n > 600) return "Range: 30 - 600";
      s.config.keepalive.intervalsSec = [Math.floor(n)];
      return null;
    },
  },
  {
    id: "keepalive.maxPingsPerIdle",
    inactiveWhen: (st) => needKeepalive(st),
    tab: "tier2",
    groupEn: "Closed-Loop Cache Keepalive",
    groupZh: "闭环提示词缓存保活",
    labelEn: "Max Pings Per Idle",
    labelZh: "单次空闲最大保活次数",
    descEn: "Upper bound on silent warm pings during one idle stretch (1 - 20, default 5).",
    descZh: "单次空闲周期内最多发送的保活心跳次数（1 - 20，默认 5 次）。",
    kind: "number",
    min: 1,
    max: 20,
    step: 1,
    unit: "x",
    getValue: (s) => s.config.keepalive.maxPingsPerIdle,
    setValue: (s, v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1 || n > 20) return "Range: 1 - 20";
      s.config.keepalive.maxPingsPerIdle = Math.floor(n);
      return null;
    },
  },
  {
    id: "keepalive.compactOnMaxPings",
    inactiveWhen: (st) => needKeepalive(st),
    tab: "tier2",
    groupEn: "Closed-Loop Cache Keepalive",
    groupZh: "闭环提示词缓存保活",
    labelEn: "Idle-to-Compact (optional)",
    labelZh: "空闲后压缩（可选）",
    descEn: "Off by default. After keepalive has sent its last ping (or the cache went cold) and you stay away one more interval, send agy's native /compact once, so your return starts from a small context.",
    descZh: "默认关闭。保活发完最后一次心跳（或缓存已冷）后若仍空闲一个间隔，就发送一次 agy 原生的 /compact，回来时从较小的上下文继续。",
    kind: "bool",
    getValue: (s) => s.config.keepalive.compactOnMaxPings,
    setValue: (s, v) => {
      s.config.keepalive.compactOnMaxPings = Boolean(v);
      return null;
    },
  },
  {
    id: "runtime.agyShim",
    tab: "tier2",
    groupEn: "Tier-2 Drop-in Runtime",
    groupZh: "Tier-2 兼容运行时",
    labelEn: "Install `agy` PATH Shim",
    labelZh: "安装 `agy` PATH 透明包装器",
    descEn: "Drop-in `agy` shim: plain-terminal sessions run in a herdr pane (closing the terminal ends it; resume with `agy -c`), and every agy it starts gets your compaction cap.",
    descZh: "安装 `agy` 命令包装器：普通终端中的会话放到 herdr 窗格里运行（关闭终端即结束，用 `agy -c` 恢复），由它启动的 agy 都会带上你的压缩上限。",
    kind: "bool",
    getValue: (s) => s.selections.agyShim === true,
    setValue: (s, v) => {
      s.selections.agyShim = Boolean(v);
      return null;
    },
  },
  {
    id: "runtime.safetyMonitor",
    tab: "tier2",
    groupEn: "Tier-2 Drop-in Runtime",
    groupZh: "Tier-2 兼容运行时",
    labelEn: "Background Safety Monitor",
    labelZh: "后台安全与限流哨兵",
    descEn: "Incrementally scans agy logs for 429 spikes, silent burns, and cloud risk alerts; persists alerts for `agy-fixpack doctor`.",
    descZh: "增量巡检 agy 日志中的 429 突发、静默空转与云端风险信号，持久化保存并在 `doctor` 中可查。",
    kind: "bool",
    getValue: (s) => s.selections.moduleE.safetyMonitor,
    setValue: (s, v) => {
      s.selections.moduleE.safetyMonitor = Boolean(v);
      return null;
    },
  },
];

// ── Option dependencies ─────────────────────────────────────────────────────
type InactiveReason = { en: string; zh: string } | null;
function needStatusline(s: TuiState): InactiveReason {
  return s.selections.statusline?.enabled !== false ? null : { en: "No effect: the status line is off.", zh: "不生效：状态栏已关闭。" };
}
function needOutputFilter(s: TuiState): InactiveReason {
  return s.selections.moduleB === "builtin-output-cap" ? null : { en: "No effect: the output filter is off.", zh: "不生效：命令输出过滤已关闭。" };
}
function needSmartGate(s: TuiState): InactiveReason {
  return s.selections.moduleD === "smart-pretooluse-gate"
    ? null
    : { en: "No effect: the L2 judge only runs with the smart (L0-L3) approval strategy.", zh: "不生效：L2 裁判只在 smart (L0-L3) 审批策略下运行。" };
}
function needJudge(s: TuiState): InactiveReason {
  return needSmartGate(s) ?? (s.config.autoApproveJudge.enabled ? null : { en: "No effect: the L2 judge is off.", zh: "不生效：L2 裁判已关闭。" });
}
function needCompaction(s: TuiState): InactiveReason {
  return s.selections.moduleA.contextCompaction400k
    ? null
    : { en: "No effect: custom compaction is off, agy compacts at its own default.", zh: "不生效：自定义压缩已关闭，agy 按自己的默认时机压缩。" };
}
function needBinding(s: TuiState): InactiveReason {
  return s.sessionBinding
    ? null
    : { en: "No effect: needs the session binding hook (Tab 1) to know which conversation a pane runs.", zh: "不生效：需要会话绑定 Hook（Tab 1）才知道窗格里运行的是哪个会话。" };
}
function needKeepalive(s: TuiState): InactiveReason {
  return needBinding(s) ?? (s.selections.moduleA.keepaliveCacheWarm ? null : { en: "No effect: cache keepalive is off.", zh: "不生效：缓存保活已关闭。" });
}
function keepaliveRoi(s: TuiState): InactiveReason {
  const base = needKeepalive(s);
  if (base) return base;
  if (s.selections.moduleA.contextCompaction400k && s.config.keepalive.minTokensRoi >= s.config.contextCap) {
    return {
      en: `Conflict: at or above the compaction cap (${s.config.contextCap.toLocaleString()}), so keepalive never runs. Lower it or raise the cap.`,
      zh: `冲突：不低于压缩上限（${s.config.contextCap.toLocaleString()}），保活永远不会运行。请调低它或调高上限。`,
    };
  }
  return null;
}

export function fieldsForTab(tab: TuiTabId): TuiFieldDef[] {
  return TUI_FIELDS.filter((f) => f.tab === tab);
}

export function createTuiState(lang: CliLang, ctxIn: TuiContext): TuiState {
  // A custom --home brings its own state dir (same derivation as the installer); otherwise the TUI would read and
  // save the real home's config while installing hooks into the custom home.
  const ctx: TuiContext = {
    ...ctxIn,
    stateDir: ctxIn.stateDir ?? (ctxIn.home ? join(ctxIn.home, ".local", "state", "agy-fixpack") : undefined),
  };
  const store = getAgyFixpackState(ctx.stateDir);
  const config = structuredClone(store.getConfig());
  const selections = structuredClone(getEffectiveSelections(ctx.stateDir));
  const manifest = readInstalledManifest(ctx.stateDir);

  return {
    lang,
    tab: "tier1",
    cursorByTab: { tier1: 0, permissions: 0, tier2: 0 },
    scrollByTab: { tier1: 0, permissions: 0, tier2: 0 },
    selections,
    config,
    sessionBinding: manifest?.sessionBindingEnabled ?? true,
    outputCapBytes: manifest?.outputCapBytes ?? 7900,
    presetIdx: 0,
    dirty: false,
    mode: "browse",
    editBuffer: "",
    editError: null,
    toast: null,
    ctx,
  };
}

export function applyPresetToTuiState(state: TuiState, presetId: TuiPresetId): void {
  if (presetId === "unattended") {
    state.selections = structuredClone(PRESET_SELECTIONS.unattended);
    state.sessionBinding = true;
    state.outputCapBytes = 7900;
  } else if (presetId === "minimal") {
    state.selections = structuredClone(PRESET_SELECTIONS.minimal);
    state.sessionBinding = true;
    state.outputCapBytes = 7900;
  } else {
    // tier1-only: zero daemon, pure native CLI hooks + statusline + rules
    state.selections = structuredClone(PRESET_SELECTIONS.unattended);
    state.selections.moduleA.contextCompaction400k = false;
    state.selections.moduleA.keepaliveCacheWarm = false;
    state.selections.moduleE.safetyMonitor = false;
    state.selections.agyShim = false;
    state.sessionBinding = true;
    state.outputCapBytes = 7900;
  }
  state.config.autoCompact = state.selections.moduleA.contextCompaction400k;
  state.config.keepalive.enabled = state.selections.moduleA.keepaliveCacheWarm;
  state.config.statusline.enabled = state.selections.statusline?.enabled !== false;
  state.config.statusline.preset = state.selections.statusline?.preset ?? "balanced";
  state.config.statusline.stackWithDefault = Boolean(state.selections.statusline?.stackWithDefault);
  state.dirty = true;
}

function normalizeForCompare(sel: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(sel ?? null));
  if (copy && typeof copy === "object") delete copy.statusline; // statusline is configured separately in the TUI
  return copy;
}

export function saveTuiState(state: TuiState): { ok: boolean; message: string } {
  const store = getAgyFixpackState(state.ctx.stateDir);

  // Apply hooks, rules, statusLine, shim, config & manifest atomically (preflights JSON first!)
  // Record the named preset when the selections still equal it.
  const pid = PRESET_ORDER[state.presetIdx];
  const presetName: "unattended" | "minimal" | "custom" =
    (pid === "unattended" || pid === "minimal") && JSON.stringify(normalizeForCompare(state.selections)) === JSON.stringify(normalizeForCompare(PRESET_SELECTIONS[pid]))
      ? pid
      : "custom";
  const res = applyModuleSelections({
    selections: state.selections,
    preset: presetName,
    home: state.ctx.home,
    projectDir: state.ctx.projectDir,
    stateDir: state.ctx.stateDir,
    shimDir: state.ctx.shimDir,
    store,
    sessionBinding: state.sessionBinding,
    outputCapBytes: state.outputCapBytes,
    configPatch: {
      contextCap: state.config.contextCap,
      autoCompact: state.selections.moduleA.contextCompaction400k,
      keepalive: {
        ...state.config.keepalive,
        enabled: state.selections.moduleA.keepaliveCacheWarm,
      },
      statusline: {
        ...state.config.statusline,
        enabled: state.selections.statusline?.enabled !== false,
        preset: state.selections.statusline?.preset ?? state.config.statusline.preset,
        stackWithDefault: Boolean(state.selections.statusline?.stackWithDefault),
      },
      autoApproveJudge: { ...state.config.autoApproveJudge },
      outputFilter: { ...state.config.outputFilter },
    },
  });

  if (!res.ok) {
    return { ok: false, message: res.errors.join("; ") };
  }

  state.dirty = false;
  const daemonLine = describeDaemonRestart(res.daemonRestart, state.lang === "zh" ? "zh" : "en");
  const capK = Math.round(state.config.contextCap / 1000);
  const hookCount = res.manifest?.installedHookKeys.length ?? 0;
  const rulesTag = rulesAreDisabled(state.selections) ? "off" : state.selections.moduleC.target;
  const filterRule = state.selections.moduleB === "builtin-output-cap";
  return {
    ok: true,
    message: tr(
      state.lang,
      `Saved & applied! (${hookCount} hooks, statusLine=${res.manifest?.statusLineInstalled ? "on" : "off"}, rules=${rulesTag}, cap=${capK}k${filterRule ? ", settings.json +permissions.allow for the output filter" : ""})`,
      `保存并应用成功！（${hookCount} 个 Hook，状态栏=${res.manifest?.statusLineInstalled ? "开启" : "关闭"}，规则=${rulesTag}，上限=${capK}k${filterRule ? "，settings.json 已为输出过滤器加入 permissions.allow 规则" : ""}）`,
    ) + (daemonLine ? ` ${daemonLine}` : ""),
  };
}

export type TuiActionResult = "continue" | "exit";

export function parseKeySequence(chunk: Buffer | string): string {
  const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  if (s === "\x03") return "ctrl-c";
  if (s === "\x1b") return "esc";
  if (s === "\r" || s === "\n") return "enter";
  if (s === "\t") return "tab";
  if (s === "\x1b[Z") return "shift-tab";
  if (s === "\x7f" || s === "\b") return "backspace";
  if (s === "\x1b[A" || s === "\x1bOA") return "up";
  if (s === "\x1b[B" || s === "\x1bOB") return "down";
  if (s === "\x1b[C" || s === "\x1bOC") return "right";
  if (s === "\x1b[D" || s === "\x1bOD") return "left";
  if (s === " ") return "space";
  return s;
}

export function applyTuiKey(state: TuiState, key: string): TuiActionResult {
  if (key === "ctrl-c") return "exit";

  // ── Inline text / number edit mode ────────────────────────────────────────
  if (state.mode === "edit") {
    const fields = fieldsForTab(state.tab);
    const field = fields[state.cursorByTab[state.tab] ?? 0];
    if (!field) {
      state.mode = "browse";
      return "continue";
    }
    if (key === "esc") {
      state.mode = "browse";
      state.editError = null;
      return "continue";
    }
    if (key === "enter") {
      const val = field.kind === "number" ? Number(state.editBuffer.trim()) : state.editBuffer;
      const err = field.setValue(state, val);
      if (err) {
        state.editError = err;
        return "continue";
      }
      state.dirty = true;
      state.mode = "browse";
      state.editError = null;
      state.toast = null;
      return "continue";
    }
    if (key === "backspace") {
      state.editBuffer = state.editBuffer.slice(0, -1);
      state.editError = null;
      return "continue";
    }
    if (key === "space") {
      state.editBuffer += " ";
      state.editError = null;
      return "continue";
    }
    if (key === "up" || key === "down" || key === "left" || key === "right" || key === "tab" || key === "shift-tab") {
      return "continue";
    }
    // Accept printable characters (including pasted text)
    if (key.length >= 1 && !key.startsWith("\x1b") && !/[\x00-\x1f]/.test(key)) {
      state.editBuffer += key;
      state.editError = null;
    }
    return "continue";
  }

  // ── Confirm uninstall modal ───────────────────────────────────────────────
  if (state.mode === "confirm-uninstall") {
    const lower = key.toLowerCase();
    if (lower === "y") {
      const res = uninstallAll({
        home: state.ctx.home,
        projectDir: state.ctx.projectDir,
        stateDir: state.ctx.stateDir,
        shimDir: state.ctx.shimDir,
      });
      state.mode = "browse";
      if (!res.ok) {
        state.toast = { kind: "err", text: res.errors.join("; ") };
        return "continue";
      }
      state.dirty = false;
      const daemonNote =
        res.stoppedDaemonPid !== null
          ? `pid=${res.stoppedDaemonPid}`
          : res.stillRunningDaemonPid !== null
            ? `still running pid=${res.stillRunningDaemonPid}`
            : tr(state.lang, "none", "无");
      state.toast = {
        kind: "ok",
        text: tr(
          state.lang,
          `Uninstalled cleanly (${res.removedHooks.length} hooks removed, daemon=${daemonNote}).`,
          `已完整卸载（移除 ${res.removedHooks.length} 个 Hook，守护进程=${daemonNote}）。`,
        ),
      };
      return "continue";
    }
    state.mode = "browse";
    state.toast = { kind: "info", text: tr(state.lang, "Uninstall cancelled.", "已取消卸载。") };
    return "continue";
  }

  // ── Confirm quit with unsaved changes ─────────────────────────────────────
  if (state.mode === "confirm-quit") {
    const lower = key.toLowerCase();
    if (lower === "s") {
      const res = saveTuiState(state);
      if (res.ok) return "exit";
      state.mode = "browse";
      state.toast = { kind: "err", text: res.message };
      return "continue";
    }
    if (lower === "d" || lower === "q") return "exit";
    state.mode = "browse";
    return "continue";
  }

  // ── Browse mode ───────────────────────────────────────────────────────────
  const fields = fieldsForTab(state.tab);
  const curIdx = Math.min(state.cursorByTab[state.tab] ?? 0, Math.max(0, fields.length - 1));
  const field = fields[curIdx];
  const lower = key.toLowerCase();

  if (lower === "q" || key === "esc") {
    if (state.dirty) {
      state.mode = "confirm-quit";
      return "continue";
    }
    return "exit";
  }

  if (key === "tab" || key === "shift-tab") {
    const idx = TABS.findIndex((t) => t.id === state.tab);
    const delta = key === "tab" ? 1 : -1;
    state.tab = TABS[(idx + delta + TABS.length) % TABS.length]!.id;
    state.toast = null;
    return "continue";
  }
  if (key === "1") { state.tab = "tier1"; return "continue"; }
  if (key === "2") { state.tab = "permissions"; return "continue"; }
  if (key === "3") { state.tab = "tier2"; return "continue"; }

  if (key === "up" || lower === "k") {
    state.cursorByTab[state.tab] = curIdx > 0 ? curIdx - 1 : fields.length - 1;
    return "continue";
  }
  if (key === "down" || lower === "j") {
    state.cursorByTab[state.tab] = curIdx + 1 < fields.length ? curIdx + 1 : 0;
    return "continue";
  }

  if (lower === "l") {
    state.lang = state.lang === "zh" ? "en" : "zh";
    state.toast = {
      kind: "info",
      text: state.lang === "zh" ? "界面已切换为中文。" : "Interface switched to English.",
    };
    return "continue";
  }

  if (lower === "p") {
    state.presetIdx = (state.presetIdx + 1) % PRESET_ORDER.length;
    const pid = PRESET_ORDER[state.presetIdx]!;
    applyPresetToTuiState(state, pid);
    const presetNames: Record<TuiPresetId, [string, string]> = {
      unattended: ["Unattended Recommended", "无人值守推荐"],
      "tier1-only": ["Tier-1 Native CLI Only", "仅 Tier-1 原生增强 (零守护进程)"],
      minimal: ["Minimal", "极简模式"],
    };
    state.toast = {
      kind: "info",
      text: tr(
        state.lang,
        `Loaded preset: ${presetNames[pid][0]} (press S to save & apply).`,
        `已载入预设：${presetNames[pid][1]}（按 S 保存并应用）。`,
      ),
    };
    return "continue";
  }

  if (lower === "s") {
    const res = saveTuiState(state);
    state.toast = { kind: res.ok ? "ok" : "err", text: res.message };
    return "continue";
  }

  if (lower === "u") {
    state.mode = "confirm-uninstall";
    return "continue";
  }

  if (!field) return "continue";

  // Toggle / adjust / edit active field
  if (field.kind === "bool") {
    if (key === "space" || key === "enter" || key === "left" || key === "right") {
      const nextOn = !Boolean(field.getValue(state));
      field.setValue(state, nextOn);
      state.dirty = true;
      state.toast = null;
      if (nextOn && field.enableWarningEn) {
        state.toast = { kind: "warn", text: tr(state.lang, field.enableWarningEn, field.enableWarningZh ?? field.enableWarningEn) };
      }
    }
    return "continue";
  }

  if (field.kind === "select" && field.options && field.options.length > 0) {
    if (key === "space" || key === "enter" || key === "right" || key === "left") {
      const curVal = String(field.getValue(state));
      const idx = Math.max(0, field.options.findIndex((o) => o.value === curVal));
      const delta = key === "left" ? -1 : 1;
      const next = field.options[(idx + delta + field.options.length) % field.options.length]!;
      field.setValue(state, next.value);
      state.dirty = true;
      state.toast = null;
    }
    return "continue";
  }

  if (field.kind === "number") {
    if (key === "left" || key === "right") {
      const cur = Number(field.getValue(state));
      const step = field.step ?? 1;
      const delta = key === "left" ? -step : step;
      const clamped = Math.min(field.max ?? Infinity, Math.max(field.min ?? -Infinity, cur + delta));
      field.setValue(state, clamped);
      state.dirty = true;
      state.toast = null;
      return "continue";
    }
    if (key === "enter" || key === "space") {
      state.mode = "edit";
      state.editBuffer = String(field.getValue(state));
      state.editError = null;
      return "continue";
    }
    return "continue";
  }

  if (field.kind === "text") {
    if (key === "enter" || key === "space") {
      state.mode = "edit";
      state.editBuffer = String(field.getValue(state) ?? "");
      state.editError = null;
      return "continue";
    }
  }

  return "continue";
}

// ── Screen Renderer ─────────────────────────────────────────────────────────

function formatFieldValueBadge(field: TuiFieldDef, state: TuiState, isSelected: boolean): string {
  const val = field.getValue(state);
  if (field.kind === "bool") {
    return val
      ? `${C.brightGreen}${C.bold}[ ON  ]${C.reset}`
      : `${C.gray}[ OFF ]${C.reset}`;
  }
  if (field.kind === "select") {
    const opt = field.options?.find((o) => o.value === String(val));
    const label = opt ? (state.lang === "zh" ? opt.labelZh : opt.labelEn) : String(val);
    const color = isSelected ? `${C.brightCyan}${C.bold}` : C.cyan;
    return `${color}< ${truncatePlain(label, 20)} >${C.reset}`;
  }
  if (field.kind === "number") {
    const numStr = `${Number(val).toLocaleString()}${field.unit ? ` ${field.unit}` : ""}`;
    const color = isSelected ? `${C.yellow}${C.bold}` : C.yellow;
    return `${color}< ${numStr} >${C.reset}`;
  }
  const txt = String(val ?? "").trim();
  if (!txt) {
    return `${C.gray}[ ${truncatePlain(field.placeholder || "(empty)", 20)} ]${C.reset}`;
  }
  return `${C.yellow}[ ${truncatePlain(txt, 20)} ]${C.reset}`;
}

export function renderTuiScreen(state: TuiState, cols = 104, rows = 28): string {
  // Keep 2-column right margin + 100% pure ASCII box chrome so Chinese Windows conhost/WT NEVER wraps
  const safeCols = Math.max(64, cols - 2);
  const width = Math.min(124, safeCols);
  const height = Math.max(18, rows);
  const innerW = width - 2;
  const splitMode = width >= 92;
  const leftW = splitMode ? Math.floor(innerW * 0.56) : innerW;
  const rightW = splitMode ? innerW - leftW - 1 : 0;

  const lines: string[] = [];
  const hr = (splitAt?: number): string => {
    if (splitAt !== undefined) {
      return `${C.gray}+${"-".repeat(splitAt)}+${"-".repeat(innerW - splitAt - 1)}+${C.reset}`;
    }
    return `${C.gray}+${"-".repeat(innerW)}+${C.reset}`;
  };

  // Top title bar
  const titleText = tr(state.lang, " AGY Fixpack Studio Configurator ", " AGY Fixpack 交互式配置面板 ");
  const dirtyBadge = state.dirty
    ? `${C.yellow}${C.bold}* ${tr(state.lang, "UNSAVED", "未保存")}${C.reset}`
    : `${C.green}OK ${tr(state.lang, "SYNCED", "已同步")}${C.reset}`;
  const langBadge = `${C.gray}[${state.lang === "zh" ? "中文" : "EN"}: L]${C.reset}`;
  const rightTop = ` ${dirtyBadge} ${langBadge} `;
  const fillCount = Math.max(1, innerW - displayWidth(titleText) - displayWidth(rightTop));
  lines.push(
    `${C.gray}+${C.reset}${C.brightCyan}${C.bold}${titleText}${C.reset}${C.gray}${"-".repeat(fillCount)}${C.reset}${rightTop}${C.gray}+${C.reset}`,
  );

  // Tab bar
  const tabParts = TABS.map((t) => {
    const lbl = `${t.num}. ${state.lang === "zh" ? t.labelZh : t.labelEn}`;
    return t.id === state.tab
      ? `${C.bgCyan}${C.black}${C.bold} ${lbl} ${C.reset}`
      : `${C.dim} ${lbl} ${C.reset}`;
  });
  const tabLine = ` ${tabParts.join("  ")}`;
  lines.push(`${C.gray}|${C.reset}${padAnsi(tabLine, innerW)}${C.gray}|${C.reset}`);
  lines.push(hr(splitMode ? leftW : undefined));

  // Build left-pane visual rows (group headers + selectable items)
  const fields = fieldsForTab(state.tab);
  const curIdx = Math.min(state.cursorByTab[state.tab] ?? 0, Math.max(0, fields.length - 1));
  const activeField = fields[curIdx]!;

  type VisualRow = { text: string; fieldIndex: number | null };
  const visualRows: VisualRow[] = [];
  let lastGroup = "";
  let selectedVisualRow = 0;

  fields.forEach((f, idx) => {
    const group = state.lang === "zh" ? f.groupZh : f.groupEn;
    if (group !== lastGroup) {
      if (visualRows.length > 0) visualRows.push({ text: "", fieldIndex: null });
      visualRows.push({
        text: `  ${C.cyan}${C.bold}== ${truncatePlain(group, leftW - 6)}${C.reset}`,
        fieldIndex: null,
      });
      lastGroup = group;
    }
    const isSel = idx === curIdx;
    if (isSel) selectedVisualRow = visualRows.length;

    const badge = formatFieldValueBadge(f, state, isSel);
    const badgeW = displayWidth(badge);
    const maxLblW = Math.max(10, leftW - badgeW - 6);
    const rawLbl = state.lang === "zh" ? f.labelZh : f.labelEn;
    const lbl = truncatePlain(rawLbl, maxLblW);
    const gap = Math.max(1, leftW - 4 - displayWidth(lbl) - badgeW - 1);
    const pointer = isSel ? `${C.brightCyan}${C.bold}>${C.reset}` : " ";
    const inactive = f.inactiveWhen?.(state) ?? null;
    const styledLbl = inactive ? `${C.dim}${lbl}${C.reset}` : isSel ? `${C.white}${C.bold}${lbl}${C.reset}` : lbl;
    visualRows.push({
      text: ` ${pointer} ${styledLbl}${" ".repeat(gap)}${badge} `,
      fieldIndex: idx,
    });
  });

  // Body viewport height (reserve header=3, footer=4 or 5)
  const footerRows = splitMode ? 4 : 6;
  const bodyH = Math.max(8, height - 3 - footerRows);

  // Maintain smooth scroll window keeping selected row visible
  let scroll = state.scrollByTab[state.tab] ?? 0;
  if (selectedVisualRow < scroll) scroll = Math.max(0, selectedVisualRow - 1);
  if (selectedVisualRow >= scroll + bodyH) scroll = selectedVisualRow - bodyH + 2;
  scroll = Math.max(0, Math.min(scroll, Math.max(0, visualRows.length - bodyH)));
  state.scrollByTab[state.tab] = scroll;

  // Build right-pane detail card lines
  const rightRows: string[] = [];
  if (splitMode) {
    const innerR = rightW - 2;
    const activeTitle = state.lang === "zh" ? activeField.labelZh : activeField.labelEn;
    const activeDesc = state.lang === "zh" ? activeField.descZh : activeField.descEn;
    const activeInactive = activeField.inactiveWhen?.(state) ?? null;
    rightRows.push(`${C.brightCyan}${C.bold}${truncatePlain(activeTitle, innerR)}${C.reset}`);
    rightRows.push(`${C.gray}${"-".repeat(Math.min(innerR, 38))}${C.reset}`);
    if (activeInactive) {
      for (const wl of wrapText(state.lang === "zh" ? activeInactive.zh : activeInactive.en, innerR)) rightRows.push(`${C.yellow}${wl}${C.reset}`);
    }
    for (const wl of wrapText(activeDesc, innerR)) {
      rightRows.push(wl);
    }
    if (activeField.kind === "number" && activeField.min !== undefined && activeField.max !== undefined) {
      rightRows.push("");
      const rangeLine = `${tr(state.lang, "Range", "取值范围")}: ${activeField.min.toLocaleString()} - ${activeField.max.toLocaleString()} (${tr(state.lang, "Left/Right step, Enter edit", "左右键步进，回车手输")})`;
      for (const wl of wrapText(rangeLine, innerR)) {
        rightRows.push(`${C.dim}${wl}${C.reset}`);
      }
    } else if (activeField.kind === "text") {
      rightRows.push("");
      rightRows.push(`${C.dim}${tr(state.lang, "Press Enter to edit text", "按 Enter 编辑文本")}${C.reset}`);
    }

    rightRows.push("");
    rightRows.push(`${C.cyan}${C.bold}${tr(state.lang, "Summary / Live Config", "当前配置摘要")}${C.reset}`);
    rightRows.push(`${C.gray}${"-".repeat(Math.min(innerR, 38))}${C.reset}`);
    const capK = Math.round(state.config.contextCap / 1000);
    const judgeTag = state.config.autoApproveJudge.enabled
      ? state.selections.moduleD === "unchanged"
        ? `${C.yellow}ON${C.reset} (${tr(state.lang, "inactive: mode=unchanged", "未生效: 策略为原生")})`
        : `${C.green}ON${C.reset} (${truncatePlain(state.config.autoApproveJudge.model || "unset", 14)}, L3:${state.config.autoApproveJudge.fallback})`
      : `${C.gray}OFF${C.reset} (L3:${state.config.autoApproveJudge.fallback})`;
    rightRows.push(`  Tier 1 HUD   : ${state.selections.statusline?.enabled !== false ? `${C.green}ON${C.reset} (${state.selections.statusline?.preset})` : `${C.gray}OFF${C.reset}`}`);
    rightRows.push(`  Output Filter: ${state.selections.moduleB === "builtin-output-cap" ? `${C.green}ON${C.reset} (${state.outputCapBytes}B${state.config.outputFilter.wrapBuildCommands ? `, ${C.yellow}+build${C.reset}` : ""})` :`${C.gray}OFF${C.reset}`}`);
    rightRows.push(`  Auto-Approve : ${C.cyan}${state.selections.moduleD}${C.reset}`);
    rightRows.push(`  LLM Judge    : ${judgeTag}`);
    rightRows.push(`  Compaction   : ${state.selections.moduleA.contextCompaction400k ? `${C.green}ON${C.reset} (${capK}k)` : `${C.gray}OFF${C.reset}`}`);
    rightRows.push(`  Keepalive    : ${state.selections.moduleA.keepaliveCacheWarm ? `${C.green}ON${C.reset}` : `${C.gray}OFF${C.reset}`}  |  Shim: ${state.selections.agyShim ? `${C.green}ON${C.reset}` : `${C.gray}OFF${C.reset}`}`);
  }

  for (let r = 0; r < bodyH; r += 1) {
    const vIdx = scroll + r;
    const leftText = visualRows[vIdx]?.text ?? "";
    if (splitMode) {
      const rText = rightRows[r] ?? "";
      lines.push(
        `${C.gray}|${C.reset}${padAnsi(leftText, leftW)}${C.gray}|${C.reset} ${padAnsi(rText, rightW - 2)} ${C.gray}|${C.reset}`,
      );
    } else {
      lines.push(`${C.gray}|${C.reset}${padAnsi(leftText, innerW)}${C.gray}|${C.reset}`);
    }
  }

  lines.push(hr(splitMode ? leftW : undefined));

  // Compact-mode active description row
  if (!splitMode) {
    const reason = activeField.inactiveWhen?.(state) ?? null;
    const desc = reason ? (state.lang === "zh" ? reason.zh : reason.en) : state.lang === "zh" ? activeField.descZh : activeField.descEn;
    lines.push(`${C.gray}|${C.reset} ${padAnsi(`${C.dim}${truncatePlain(desc, innerW - 2)}${C.reset}`, innerW - 2)} ${C.gray}|${C.reset}`);
  }

  // Status / modal / inline editor row
  let statusLine = "";
  if (state.mode === "edit") {
    const lbl = state.lang === "zh" ? activeField.labelZh : activeField.labelEn;
    const errPart = state.editError ? `  ${C.red}(${state.editError})${C.reset}` : "";
    statusLine = `${C.yellow}${C.bold}[EDIT] ${lbl}:${C.reset} ${C.white}${state.editBuffer}${C.brightCyan}_${C.reset}${errPart}  ${C.gray}[Enter ${tr(state.lang, "OK", "确认")} / Esc ${tr(state.lang, "Cancel", "取消")}]${C.reset}`;
  } else if (state.mode === "confirm-uninstall") {
    statusLine = `${C.red}${C.bold}[!] ${tr(state.lang, "Uninstall all agy-fixpack hooks, rules, statusLine, shim & stop daemon? [Y] Confirm / [N] Cancel", "确认完整卸载所有 Hook、规则、状态栏、Shim 并停止后台守护进程？[Y] 确认 / [N] 取消")}${C.reset}`;
  } else if (state.mode === "confirm-quit") {
    statusLine = `${C.yellow}${C.bold}[!] ${tr(state.lang, "You have unsaved changes. [S] Save & Exit  [D] Discard & Exit  [Esc] Stay", "您有尚未保存的修改：[S] 保存并退出  [D] 放弃并退出  [Esc] 返回")}${C.reset}`;
  } else if (state.toast) {
    const color = state.toast.kind === "ok" ? C.brightGreen : state.toast.kind === "err" ? C.red : state.toast.kind === "warn" ? C.yellow : C.brightCyan;
    const icon = state.toast.kind === "ok" ? "[OK]" : state.toast.kind === "err" ? "[ERR]" : state.toast.kind === "warn" ? "[!]" : "[i]";
    statusLine = `${color}${icon} ${truncatePlain(state.toast.text, innerW - 8)}${C.reset}`;
  } else {
    statusLine = `${C.dim}${tr(
      state.lang,
      "Tip: Press [P] to cycle presets (Unattended / Tier-1 Only / Minimal), [S] to save & apply.",
      "提示：按 [P] 快速切换预设（推荐 / 仅 Tier-1 / 极简），按 [S] 保存并立即生效。",
    )}${C.reset}`;
  }
  lines.push(`${C.gray}|${C.reset} ${padAnsi(statusLine, innerW - 2)} ${C.gray}|${C.reset}`);

  // Hotkey legend bar (100% ASCII labels, fits cleanly at 90-100 cols so Q Quit never truncates)
  const keysBar = tr(
    state.lang,
    " Up/Dn Move  Space/Enter Edit  L/R Step  Tab/1-3 Tabs  P Preset  L Lang  S Save  U Uninst  Q Quit",
    " 上下移动  回车/空格改  左右步进  Tab/1-3切页  P预设  L语言  S保存  U卸载  Q退出",
  );
  lines.push(`${C.gray}|${C.reset}${padAnsi(`${C.cyan}${truncatePlain(keysBar, innerW)}${C.reset}`, innerW)}${C.gray}|${C.reset}`);
  lines.push(hr());

  // No trailing newline: on a terminal exactly `rows` tall it would scroll the title line off the screen.
  return `\x1b[H\x1b[2J${lines.join("\n")}`;
}

// ── Live Interactive Runner ─────────────────────────────────────────────────

export async function runSetupTui(
  lang: CliLang,
  ctx: TuiContext,
  io: { input?: typeof defaultInput; output?: typeof defaultOutput } = {},
): Promise<number> {
  const input = io.input ?? defaultInput;
  const output = io.output ?? defaultOutput;
  const state = createTuiState(lang, ctx);

  return new Promise<number>((resolveCode) => {
    const wasRaw = Boolean(input.isRaw);
    const enterAltScreen = "\x1b[?1049h\x1b[?25l";
    const exitAltScreen = "\x1b[?25h\x1b[?1049l";

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      input.off("data", onData);
      output.off("resize", render);
      process.off("SIGINT", onSigInt);
      try {
        if (input.isTTY) input.setRawMode(wasRaw);
      } catch {}
      try {
        input.pause();
      } catch {}
      try {
        output.write(exitAltScreen);
      } catch {}
    };

    const render = () => {
      const cols = output.columns || 104;
      const rows = output.rows || 28;
      output.write(renderTuiScreen(state, cols, rows));
    };

    const onSigInt = () => {
      cleanup();
      resolveCode(0);
    };

    const onData = (chunk: Buffer | string) => {
      try {
        const key = parseKeySequence(chunk);
        const action = applyTuiKey(state, key);
        if (action === "exit") {
          cleanup();
          resolveCode(0);
          return;
        }
        render();
      } catch (err) {
        cleanup();
        console.error(`[agy-fixpack] TUI error: ${err instanceof Error ? err.message : String(err)}`);
        resolveCode(1);
      }
    };

    output.write(enterAltScreen);
    if (input.isTTY) input.setRawMode(true);
    input.resume();
    input.on("data", onData);
    output.on("resize", render);
    process.on("SIGINT", onSigInt);
    render();
  });
}
