<div align="center">

# AGY Fixpack

**专为 Google Antigravity CLI（`agy`）打造的一体化、双层非侵入式修复与增强套件——使用体验与原生 `agy` 100% 一致。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >=20](https://img.shields.io/badge/Node-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Bun >=1.4](https://img.shields.io/badge/Bun-%3E%3D1.4-f472b6.svg)](https://bun.sh/)
[![Platform: Windows | macOS | Linux](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-64748b.svg)](#跨平台支持与深度文档)

[English](README.md) | **简体中文**

</div>

---

> **完全非侵入式改造 · 100% 原生 `agy-cli` 使用体验**
> - **零二进制修改、零覆盖用户配置**：全部基于 Antigravity 官方扩展点与可选外层包装实现；绝不覆盖你原有的 Hook、`AGENTS.md`、`settings.json`，绝不波及 `claude`、`codex`、`opencode`、`pi` 或普通终端，且支持 `agy-fixpack uninstall` 一键无损还原。
> - **命令行与交互习惯完全一致**：继续在你习惯的任何终端、IDE 内置终端或 `herdr` 中使用完全相同的 `agy` 参数、斜杠命令、快捷键与退出码，无需改变任何工作流。

**一句话概览** — **Tier 1** 基于官方原生能力零守护进程运行（支持分模型池配额的响应式底部状态栏、7.9 KB 输出压缩、L0–L3 白名单逐级上抛权限门禁 + 可选两阶段推理盲/输出盲 LLM 裁判、带 1 行进度播报的隔离规则、防死循环收尾护栏、`doctor` 体检）；**Tier 2** 提供 100% 兼容原生命令行的外部运行时（`30k–450k` 可调 4 层压缩、闭环缓存保活、持久化云端安全哨兵、无头 `-p` 自动压缩接力，以及已在 `herdr` 内复用绝不套娃）。

<p align="center">
  <img src="docs/assets/setup-tui-zh.gif" alt="agy-fixpack 交互式 setup 配置面板演示" width="820" />
</p>

---

## 为什么选择 `agy-fixpack`？

| 原生 `agy` 常见痛点 | `agy-fixpack` 的解法 |
| :--- | :--- |
| **自动压缩触发过晚且不可调**（~506k 才触发；手动 `/compact` 偶发失效） | **自定义 `30k–450k` 上下文上限**（默认 `400k`），提前后台预计算并用四层交接无损换代（`git` 状态、命令与报错、7 段结构化摘要、20k 用户原话尾段、原日志索引）。 |
| **超过 10 KB 的测试/构建日志会落盘**，额外浪费轮次 | **透明 7.9 KB 输出精简** 自动提取报错上下文、折叠进度条噪声、严格保留退出码，且启动时 **零额外工具 Schema 开销**。 |
| **权限二选一困境**（裸跑 `--dangerously-skip-permissions` 太危险，手动确认太频繁） | **L0–L3 白名单逐级上抛门禁** 硬性拦截灾难级凭据/SSRF/破坏性操作（L0），自动放行安全读写与测试白名单（L1），可选用推理盲/输出盲 LLM 裁判补充放行灰区（L2），其余统一落入可配 L3 兜底（`ask` 人工确认或 `deny`）。 |
| **等待构建或思考时前缀缓存过期** | **闭环前缀缓存保活** 仅在 `>= 120k` 时启用（Gemini 4 `195s` / Claude `270s`，未命中自动降级为 `120s`，冷掉自动中止）。 |
| **额度暗坑与死循环**（自定义 Agent 4 倍扣费、动态 Hook 污染首轮缓存） | **`doctor` 提前体检 + 收尾护栏** 一键排查 4 倍扣费与缓存污染，收尾无进展自动放行防卡死。 |

---

## 清晰的 Tier 1 / Tier 2 双层架构

`agy-fixpack` **不绑定任何特定前端**——你可以在任意终端、IDE 内置终端或外部终端复用器中使用：

```mermaid
flowchart TB
    subgraph T1["Tier 1 — 原生 agy CLI 能力（零守护进程）"]
        SL["响应式状态栏 HUD（官方 settings.json statusLine）"]
        OF["7.9 KB 命令输出压缩（零首轮 Token 占用）"]
        AA["L0-L3 白名单逐级上抛权限门禁"]
        RL["隔离工程规则 + 1 行进度播报"]
        SG["防卡死收尾门禁（最多 3 次重试 + 无进展自动放行）"]
        DOC["Doctor 全项体检、安全告警与本地缓存存活分布"]
    end

    subgraph T2["Tier 2 — 100% 兼容原生 agy 的外部运行时"]
        SHIM["agy-fixpack agy / 可选 PATH 包装器"]
        INHERDR["已在 herdr 中？直接复用，绝不嵌套双层"]
        PLAIN["普通终端？自动托管至 herdr 并无缝附着"]
        PRINT["无头 -p 模式？无需 herdr，触发上限自动 4 层压缩接力"]
        DAEMON["后台守护进程：30k-450k 压缩、闭环保活、安全监控"]
    end

    T1 --> AGY["官方 Google Antigravity CLI（agy）"]
    SHIM --> INHERDR & PLAIN & PRINT
    INHERDR & PLAIN --> DAEMON
```

- **Tier 1（纯原生 `agy` 能力）**：仅使用官方 `hooks.json`、`settings.json`（`statusLine`）与独立规则文件，不启动任何后台常驻进程。
- **Tier 2（外部增强运行时）**：提供 `agy-fixpack agy`（及可选 `agy-shim`）与 `agy-fixpack daemon`，实现 `30k–450k` 可调自动压缩、闭环缓存保活与云端安全日志监控：
  - **已在 `herdr` 窗格中？** 直接复用当前 `herdr` 终端并确保守护进程在线，**绝不套娃**。
  - **在普通终端中？** 自动拉起 `herdr`（`hc`）与后台守护进程并透明附着（若未安装 `hc`，则优雅降级直连原生 `agy`）。
  - **无头模式（`agy -p "..."`）？** 不依赖 `herdr`，到达上限自动生成 4 层交接并接力下一代会话，透明维护 `--conversation` / `-r` / `--resume` 会话 ID 映射。
  - **工具子命令（`acp`、`models`、`mcp`、`help`、`--version` 等）或 `AGY_FIXPACK_BYPASS=1`**：原封不动直通真实 `agy` 二进制。

### `agy` CLI 与 Antigravity Desktop 生效范围对比

由于 `agy` CLI 与 Antigravity Desktop 共享 `~/.gemini/config/`（`hooks.json` 与 `rules/`），**Tier 1 大部分能力安装一次即可双端同时生效**：

| 能力模块 | `agy` CLI | Antigravity Desktop / IDE | 说明 |
| :--- | :---: | :---: | :--- |
| **7.9 KB 命令输出瘦身**（`PreToolUse overwrite` + `PostToolUse`） | 支持 | 预期支持（共享 `hooks.json`，待重新实测） | 双端均可将高噪命令输出实时压缩至 7.9 KB 内联返回 |
| **L0–L3 权限门禁 + 可选 L2 LLM 裁判**（`PreToolUse`） | 支持 | 预期支持（共享 `hooks.json`，待重新实测） | 共享全局 `hooks.json`（可用 `feature uninstall auto-approve` 随时单独关闭） |
| **隔离工程规则**（`~/.gemini/config/rules/`）与 **Stop 护栏** | 支持 | **支持** | 共享全局规则与 Hook 注册表 |
| **响应式状态栏 HUD**（`settings.json statusLine`） | 支持 | 不适用 | CLI 专属 TUI 底部状态栏协议 |
| **Tier 2**（自定义上限压缩、闭环保活、`agy-shim`） | 支持 | 不适用 | 依赖 `herdr` PTY 窗格编排与 CLI 包装器 |

---

## 响应式状态栏 HUD（`statusline`）

`agy-fixpack` 通过官方 `statusLine` 接入零依赖状态栏，随终端宽度（`>=110`、`80–109`、`<80` 列）自适应排版，支持 `NO_COLOR`，并按你设置的 `30k–450k` 上限实时计算进度：

**宽屏终端（`>= 110` 列 — 2 行完整展示）：**
```text
Gemini 4 Neon (High) · ████░░░░░░ 184k/400k (46%) · 62.4 tok/s
Cache 88% (day 91%) · Today 1.2M tok · Gem-5h 71% (2h19m) · Gem-wk 32% (4d) · 3P-5h 100% · Tier2: Gen #1 · KA 195s
```

**中等终端（`80–109` 列 — 2 行紧凑展示）：**
```text
G4 Neon·H · ████░░░░ 184k/400k (46%) · 62.4 tok/s
Cache 88% · Today 1.2M tok · Gem-5h 71% · Gem-wk 32% · Gen #1·KA 195s
```

**窄屏终端（`< 80` 列或 `preset=compact` — 单行极简展示）：**
```text
G4 Neon·H · ███░░░ 184k/400k (46%) · 88% cache · Gem-5h 71%
```

支持配置 `preset=compact|balanced|full`、`stackWithDefault`、`showTps`、`showDailyStats`、`showQuota` 与 `showTier2Status`。Tier-2 徽标反映 daemon 的真实状态：没有新鲜心跳时显示 `Tier2: offline`；daemon 在运行但没有接管当前 pane 时显示 `not managing this pane`；接管时显示 `Gen #N` 与保活状态（`KA 195s` / `KA 120s` / `KA off(cold)`，或不保活的原因：`KA <min`、`KA max`、`KA n/a(model)`——保活只针对 Gemini 4 与 Claude）。

---

> 想了解这套工具背后的**设计思路与方案取舍**（不写成枯燥的技术规范，而是讲清每项方案为什么这样做）？请直接阅读 **[`docs/design-ideas.zh-CN.md`](docs/design-ideas.zh-CN.md)**（English: [`docs/design-ideas.md`](docs/design-ideas.md)）。

## 工作原理（How It Works）

`agy-fixpack` 不修改也不二进制魔改 `agy`，所有能力都建立在 Antigravity 官方扩展机制与清晰的外层编排之上：

### 1. Tier 1 — 纯官方扩展点（零后台守护进程）
- **7.9 KB 透明输出精简**：前置 Hook 只对 L1 判定安全的高噪命令改走有界过滤器执行（命令保持明文——编码后的命令会被 agy 自己的安全监控判为混淆），去除 ANSI / 进度条刷屏，保留报错行与原始退出码，在日志超过 10 KB 落盘之前直接内联返回，且首轮 **0 额外工具 Schema 占用**。由于 agy 会在终端沙箱外执行被 hook 改写的命令，setup 会在 `settings.json` 中为过滤器加入一条受管的 `permissions.allow` 规则（卸载时移除）；灰区命令永远不会被改写。
- **L0–L3 权限门禁（+ 可选两阶段 L2 灰区 LLM 裁判）**：按 agy 真实的 `PreToolUse` 语义实现（已用真机探针验证：`allow` 是**中立值**，把决定交回 agy 自己的 Agent Mode / 工具权限策略；`auto_approve` 才是真正放行；多个 hook 取最严格的结果）。Shell 命令按方言解析——Linux/macOS 上是 bash/zsh，Windows 上是 PowerShell 5.1 / 7 与 `cmd /c`——规则只看真正执行的命令，不看引号内文本或搜索关键词。**L0**（`deny`）只拦截无条件红线：删除根目录/home/系统目录、格式化与关机、提权（`sudo`、`runas`、`Start-Process -Verb RunAs`，拒绝原因会把完整命令交给你自己执行）、下载即执行（`curl | sh`、`iwr | iex`、`Invoke-Expression`）、`-EncodedCommand`、`git push --force`/`+refspec`/`--mirror`、读取宿主机凭据（`~/.ssh`、`~/.aws`、`~/.gnupg`、云与 agent 的 OAuth 令牌，包括经 symlink/通配符逃逸的读取）、云元数据 SSRF 与 `LD_PRELOAD`。**L1**（`auto_approve`）覆盖日常软件工程：工作区内的读取/搜索/编辑，常见工具链的测试/构建/lint，按清单安装依赖，本地可逆的 git 操作，删除可再生的构建产物，以及写入 agent 自己的 artifact 目录；工作区外的非敏感读取同样放行。其余都属于**灰区**：L2 关闭时交给 agy 原生策略（`allow`）；L2 开启时，由看不到推理与工具输出的两阶段分类器（`src/hooks/agy-judge-prompt.mjs`）判定放行（`auto_approve`）、硬拦截（`deny`），或交给你选择的 **L3**（`ask` 或 `deny`）。灰区示例：读取 `.env`、修改 hook/CI/`AGENTS.md`、`git reset --hard`、运行工作区脚本、安装新包、带请求体的网络请求。可通过 `autoApproveRules` 添加自己的按 token 精确匹配的命令前缀（`allowCommandPrefixes` / `excludeCommandPrefixes`，只读取用户全局 `config.json`，绝不读取仓库内配置）。每次决定都会连同所在层与工具名记录到 `<state>/debug/events.jsonl`。注意：agy 中的 `toolPermission: "strict"` 与管理员强制审查策略优先级高于任何 hook 放行（`agy-fixpack doctor` 会提示）。
- **自适应状态栏**：接入 `agy` 官方 `statusLine` 机制，每 ~300 ms 接收实时状态与分池配额 JSON（自动区分 `Gem-5h`、`Gem-wk`、`3P-5h`、`3P-wk` 并优先展示当前模型所属池），在本地按会话单调增量累计今日用量与 TPS（不重复计数），并随终端列宽自动折叠。
- **护栏与工程规则**：在独立规则文件中加入极简 1 行阶段播报（保持工具默认折叠不刷屏）。可选的 `stop-guard` 会在 agy 带着未提交改动准备结束时运行验证命令（`verifyCmd=auto` 自动识别项目测试命令：package.json 的 `test`、cargo、go、pytest、`make test`），最多把 agy 打回 3 次，重试没有进展时提前放行，并把每次决定及原因记录到 `<state>/debug/events.jsonl`。

### 2. Tier 2 — 4 层无损压缩（`30k–450k` 自定义上限）
相比等到原生 ~506k 才触发单层摘要，Tier 2 持续读取会话 Token 遥测，在撞到你设定的上限前提前后台预计算（默认提前 `60k`），并用 **4 层结构化交接**平滑换代：

```text
┌──────────────────────────────────────────────────────────────────────┐
│ L0 · 确定性硬状态    历史命令、报错、修改文件、实时 git status/diff、 │
│                     子代理句柄（程序精确提取，绝不靠模型猜）         │
├──────────────────────────────────────────────────────────────────────┤
│ L1 · 7 段结构化摘要  目标、关键决策、已完成进度、阻塞点与下一步       │
│                     （支持会话内缓存 / 沙盒 agy-cli / 外部 API）     │
├──────────────────────────────────────────────────────────────────────┤
│ L2 · 原话尾段保留    原封不动保留最近 20k tokens 用户原话与约束，     │
│                     避免核心需求被摘要改写失真                       │
├──────────────────────────────────────────────────────────────────────┤
│ L3 · 原日志归档索引  指向完整归档日志的路径，需要深度溯源时随时可查   │
└──────────────────────────────────────────────────────────────────────┘
```

### 3. Tier 2 — 100% 兼容 `agy` 的四路智能路由（零双层 `herdr`）
当你运行 `agy-fixpack agy`（或开启可选 `agy-shim` 后直接敲 `agy`）时，轻量路由器会自动选择最合适的执行路径：
1. **元命令 / 协议子命令**（`acp`、`models`、`mcp`、`--help`、`--version` 或 `AGY_FIXPACK_BYPASS=1`）→ 原样直通真实 `agy` 二进制。
2. **已在 `herdr` 中的交互式终端** → 识别当前 `herdr` 环境并**直接复用（绝不嵌套第二层）**，确保后台 daemon 在线后原位启动真实 `agy`。
3. **普通终端中的交互式会话** → 自动拉起 `herdr`（`hc`）与后台 daemon，在 `hc` 内启动真实 `agy` 并立刻透明附着回当前终端，交互手感与原生完全一致。
4. **无头模式（`agy -p`）** → 无需 `herdr`；到达自定义上下文上限时，`PreInvocation` 先让仍处于热缓存的会话自己写交接摘要（复用前缀缓存），然后在下一次模型调用前刹停，并在新的一代中继续；模型不理会摘要请求时，由外部摘要器接手。交接文件末尾附完整的原始任务，`--conversation` / `-r` / `--resume` 会跨代映射。注意：`-p` 模式下 agy 无法询问用户，灰区调用除非被 L2 裁判（或 L1）放行，否则会被拒绝。

### 4. 闭环前缀缓存保活与严格隔离
- **自适应闭环保活**：仅在上下文达到 `120k` 以上时按模型家族保活（Gemini 4 默认 `195s`，Claude 默认 `270s`）。若实测保活命中失败，自动收紧至 `120s`；若 `120s` 仍未命中则自动中止当次空闲保活，避免无效消耗。
- **严格仅限 `agy`**：所有 Hook、守护进程与包装层都会严格校验目标为 `agy`，绝不触碰 `claude`、`codex`、`opencode`、`pi` 或普通 Shell 终端。

---

## 快速开始

### 环境准备
- [Bun](https://bun.sh/)（`>= 1.4`）与 [Node.js](https://nodejs.org/)（`>= 20`）
- Google Antigravity CLI（`agy`）
- Tier 2 交互式托管可选依赖：[`herdr`](https://github.com/herdrdev/herdr)（`hc`）

### 1. 克隆并注册 CLI
```bash
git clone https://github.com/beforetheflood/agy-fixpack.git
cd agy-fixpack
bun install
bun link   # 全局注册 `agy-fixpack`（也可直接用 `bun run <script>`）
```

> **系统语言自动识别（中文 / English）：** 所有 CLI 命令都会根据系统区域设置自动切换简体中文或英文，也可随时使用 `--lang zh`、`--lang en` 或环境变量 `AGY_FIXPACK_LANG=zh|en` 手动指定。

### 2. Tier 1 — 交互式配置面板与体检
```bash
# 全屏类 GUI 交互式配置面板（3 分页、内联编辑、预设快捷切换、实时中英文、保存/卸载）
agy-fixpack setup

# 一键非交互安装（--preset unattended | tier1-only | minimal）
agy-fixpack setup --preset unattended --yes

# 体检工具链、状态栏、agy-shim PATH 优先级、#1890 4倍扣费陷阱、缓存留存率与持久化安全告警
agy-fixpack doctor   # 还会报告受管 hook 缺失、Tier-2 daemon 未运行、L2 裁判不可达以及 toolPermission=strict
```

### 3. Tier 2 — 使用 100% 兼容原生 `agy` 的运行时
```bash
# 直接通过包装器启动（所有参数、子命令与原生 agy 100% 一致）
agy-fixpack agy
agy-fixpack agy -p "修复失败的测试并总结改动"

# 或启用可选 PATH 包装器，之后直接输入 `agy` 即可自动享受 Tier 2 托管
agy-fixpack feature install agy-shim

# 在 30k–450k 范围内自由调整上下文压缩上限（默认 400k）
agy-fixpack feature config compaction --set contextCap=320000

# 手动运行后台守护进程（或由 `agy-fixpack agy` 自动拉起）
agy-fixpack daemon
agy-fixpack daemon --once --json
```

---

## 全部 10 项功能独立安装、配置与卸载

两层共计 10 个模块均可独立查看状态、单独安装、按键值调参或单独卸载：

```bash
agy-fixpack feature list
agy-fixpack feature install <功能ID>
agy-fixpack feature config <功能ID> --set key=value [--set key2=value2]
agy-fixpack feature uninstall <功能ID>
```

| 功能 ID | 层级 | 推荐预设默认 | 常用可配参数（`--set`） |
| :--- | :---: | :---: | :--- |
| `statusline` | T1 | 开启 | `preset=compact\|balanced\|full`、`stackWithDefault`、`showTps`、`showDailyStats`、`showQuota`、`showTier2Status` |
| `output-filter` | T1 | 开启 | `enabled=true\|false`、`capBytes=7900`（`512–65536`） |
| `auto-approve` | T1 | 开启 | `mode=smart-pretooluse-gate\|herdr-skip-perms-blacklist\|unchanged`，可选 L2 裁判与 L3 兜底：`llmJudge`、`judgeBaseUrl`、`judgeModel`、`judgeApiKeyEnv`、`judgeReasoningEffort`、`judgeFallback=ask\|deny`、`judgeTimeoutMs`、`judgeCacheTtlSec`、`judgeStage2ReasoningEffort`；用户前缀规则 `allowCommandPrefixes` / `excludeCommandPrefixes`（用 `;` 分隔） |
| `rules` | T1 | 开启 | `target=global-rule\|project-rule\|fenced-agents-md`、`fastIo`、`unattendedDiscipline`、`narrateProgress` |
| `stop-guard` | T1 | 可选 | `enabled=true\|false`、`verifyCmd=auto\|<命令>\|""`（最多 3 次重试 + 无代码进展自动放行） |
| `session-binding` | T1 | 开启 | `enabled=true\|false`（同时兼容 `HC_TERMINAL_ID` 与 `HERDR_PANE_ID`） |
| `agy-shim` | T2 | 可选 | `enabled=true\|false`（跨平台无损 PATH 包装器，绝不改动原生二进制） |
| `compaction` | T2 | 开启 | `contextCap=400000`（`30000–450000`）、`precomputeLead=60000`、`rawUserTailTokens=20000`、`summarizerMode=in-session-cached\|agy-cli\|openai-compatible`、`strategy=clear-splice\|native-compact` |
| `keepalive` | T2 | 开启 | `enabled=true\|false`、`intervalsSec=195`、`maxPingsPerIdle=5`、`minTokensRoi=120000`、`compactOnMaxPings=false`（Idle-to-Compact：保活次数用完、你仍未回来时压缩一次） |
| `safety-monitor` | T2 | 开启 | `enabled=true\|false`（`429` 限流突刺、静默烧额度、脱敏云端安全日志巡检） |

---

## 一键无痕卸载

卸载时会自动停止运行中的后台守护进程并关闭 Tier-2 配置开关，逐字节还原安装前的 `hooks.json`、`settings.json`（若你安装后替换成了自己的新 `statusLine` 则完整保留不覆盖）与 `AGENTS.md`，仅移除 `agy-fixpack-*` Hook、受管规则块与 PATH 包装器，绝不触碰你自己的 Hook 或其他 Agent 配置：

```bash
agy-fixpack uninstall
```

---

## 跨平台支持与深度文档

面向 **Windows 11 (`x64`)**、**Ubuntu Linux (`24.04 x86_64`)** 与 **macOS (`Darwin arm64`)** 设计。当前真实环境状态：Linux 已对真实 `agy` CLI 完成端到端验证；Windows 与 macOS 的命令解析有测试覆盖，但 2026-12 重构后的真机复测尚未完成。背景资料：

- [`docs/design-ideas.zh-CN.md`](docs/design-ideas.zh-CN.md)（[English](docs/design-ideas.md)）— 设计思路与方案取舍（通俗讲清 2-Tier 边界、四层压缩、7.9 KB 包裹、L0–L3 权限门禁、闭环保活与状态栏设计）
- [`docs/verification.md`](docs/verification.md) — 三平台验证矩阵、状态栏与包装器测试、原生 `agy` 实测结果
- [`docs/research/README.md`](docs/research/README.md) — 技术调研专题目录
  - [`why-not-alternatives.md`](docs/research/why-not-alternatives.md) — 为什么放弃 ACP、Desktop 2.0、Python SDK、改 `.db`、`/btw` 与外挂 MCP
  - [`compaction-benchmarks.md`](docs/research/compaction-benchmarks.md) — 原生 `/compact` 解剖与三组 A/B/C 对比实测
  - [`cache-ttl-study.md`](docs/research/cache-ttl-study.md) — 前缀缓存存活实测分布与闭环保活设计

---

## 致谢（Acknowledgments）

`agy-fixpack` 的设计与演进离不开以下开源社区项目的启发与生态基石，在此致以诚挚感谢：

- **[`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)**（MIT）— 内联输出字节阈值洞察与毫秒级 `SessionStart` 绑定思路。
- **[`zou172866/Antigravity-agy-dart`](https://github.com/zou172866/Antigravity-agy-dart)**（MIT）— 大日志失败行提纯、安全监控及 Gemini 4 缓存重算 ROI 建模思路。
- **[`oil-oil/agy-fast-io`](https://github.com/oil-oil/agy-fast-io)**（MIT）— 极简防废话与高效 I/O 工程规则风格。
- **[`onkarbadve/agy-auto`](https://github.com/onkarbadve/agy-auto)**（MIT）— 三层 `PreToolUse` 自动审批门禁架构。
- **[`wjgoarxiv/litgravity`](https://github.com/wjgoarxiv/litgravity)**（MIT）— 工程护栏与规范化工作流启发。
- **[`anomalyco/opencode`](https://github.com/anomalyco/opencode)**（MIT）— 多级渐进降级、7 段式摘要模板与 60k 提前后台预计算机制。
- **[`openai/codex`](https://github.com/openai/codex)**（Apache-2.0）— 跨压缩窗口保留近期用户原话尾段的设计思路。
- **[`herdrdev/herdr`](https://github.com/herdrdev/herdr)**（MIT）— 支撑 Tier 2 交互式会话托管的底层终端复用器。
- **[`devswha/ovis`](https://github.com/devswha/ovis)**（MIT）— `herdr` 生态中可自由搭配的第三方前端客户端。

完整第三方协议说明及非 MIT/未授权代码排除声明请参阅 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

---

## 开源协议

[MIT](LICENSE)
