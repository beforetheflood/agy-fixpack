<div align="center">

# AGY Fixpack

**Google Antigravity CLI（`agy`）的配套工具：更早、可调的上下文压缩，更干净的命令输出，分层权限门禁，更好用的状态栏，以及前缀缓存保活——不修改 `agy` 本身。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >=20](https://img.shields.io/badge/Node-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Bun >=1.4](https://img.shields.io/badge/Bun-%3E%3D1.4-f472b6.svg)](https://bun.sh/)
[![Platform: Windows | macOS | Linux](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-64748b.svg)](#跨平台支持)

[English](README.md) | **简体中文**

</div>

---

- **只用官方扩展点。** 所有功能都通过 `hooks.json`、`settings.json`（`statusLine`）、规则文件和一个可选的 `agy` 包装层安装。你自己的 Hook、`AGENTS.md` 和 `settings.json` 条目都会保留，`agy-fixpack uninstall` 会把改过的文件逐字节还原。
- **`agy` 的用法不变。** 参数、斜杠命令、快捷键和退出码都和原来一样，在任意终端、IDE 终端或 `herdr` 中都能用。其他 agent（`claude`、`codex`、`opencode`、`pi`）和普通 shell 不受影响。

项目分两层：

- **Tier 1**（无后台进程）：带分池配额的状态栏、7.9 KB 命令输出过滤、L0–L3 权限门禁（可选 LLM 裁判）、规则文件、有次数上限的收尾护栏，以及 `doctor` 体检。
- **Tier 2**（可选运行时）：agy 按你设定的上限（`30k–450k`）原生压缩，每次压缩后补回 git 状态、改过的文件和近期报错；前缀缓存保活，可选空闲后压缩；云端安全日志监控。

<p align="center">
  <img src="docs/assets/setup-tui-zh.gif" alt="agy-fixpack 交互式 setup 配置面板演示" width="820" />
</p>

---

## 解决的问题

| 原生 `agy` | 使用 `agy-fixpack` 后 |
| :--- | :--- |
| 自动压缩约在 ~506k token 才触发；调节它的变量（`AGY_CLI_AUTO_COMPACT_OVERRIDE`）只在 agy 的更新日志里提过，而且 agy 的摘要不包含工作区状态 | agy 在你的上限（`30k–450k`，默认 `400k`）处原生压缩，会话不变、界面历史保留。每次压缩后（你的上限、`/compact` 或 agy 自己的压缩），下一次模型调用会收到 git status、diff 统计、改过的文件、近期失败的命令，以及摘要里没有原样引用的近期原话。 |
| 超过约 10 KB 的命令输出会落盘，要多花几次工具调用 | 安全的高噪命令改走过滤器：在 7.9 KB 以内保留报错行和退出码，不往提示词里加任何工具定义。 |
| 权限要么全放（`--dangerously-skip-permissions`），要么频繁确认 | L0 拒绝少量危险操作，L1 自动放行日常开发，其余交给 agy 自己的策略，或交给可选的 LLM 裁判（L2），兜底（L3）可选 `ask` / `deny`。 |
| 人一离开，前缀缓存就过期 | 上下文超过 `120k` 时，对空闲会话发轻量保活请求（Gemini 4 `195s` / Claude `270s`）；未命中缩短到 `120s`，再次未命中就停止。 |
| 隐性额度消耗和收尾死循环 | `doctor` 会指出按 4 倍计费的自定义 agent 配置、首轮缓存失效和已记录的云端安全告警；收尾护栏限制 agy 被打回继续干活的次数。 |

---

## 架构

```mermaid
flowchart TB
    subgraph T1["Tier 1 — agy 的 Hook、statusLine 与规则（无守护进程）"]
        SL["状态栏（settings.json statusLine）"]
        OF["7.9 KB 输出过滤"]
        AA["L0-L3 权限门禁"]
        RL["规则文件 + 一行进度说明"]
        SG["收尾护栏（最多 3 次重试，无进展放行）"]
        DOC["doctor 体检"]
    end

    subgraph T2["Tier 2 — 可选运行时"]
        SHIM["agy-fixpack agy / 可选的 agy-shim"]
        INHERDR["在 herdr 窗格内：直接在该窗格运行 agy"]
        PLAIN["普通终端：在 herdr 中托管 agy 并附着"]
        PRINT["无头 -p：带上压缩上限运行 agy，不用 herdr"]
        DAEMON["守护进程：保活、空闲后压缩、安全监控"]
    end

    T1 --> AGY["Google Antigravity CLI（agy）"]
    SHIM --> INHERDR & PLAIN & PRINT
    INHERDR & PLAIN --> DAEMON
```

- **Tier 1** 就是给 `agy` 的配置：Hook、`statusLine` 命令和规则文件，没有任何后台进程。
- **Tier 2** 提供 `agy-fixpack agy`（可通过 `agy-shim` 以 `agy` 的名字放到 `PATH` 前面）和 `agy-fixpack daemon`。`agy` 怎么启动取决于你在哪里运行：
  - **在 `herdr` 窗格内：** 包装层直接在这个窗格里运行 `agy`，并确保守护进程在运行。
  - **在普通终端：** 启动 `herdr`（`hc`）和守护进程，在新窗格里运行 `agy`，再把当前终端附着上去。以任何方式离开终端（退出 agy、关闭窗口、断开连接）都会结束这个窗格，不会留下无人看管的 agy；之后用 `agy -c` 恢复。没装 `hc` 时直接运行 `agy`。
  - **无头模式（`agy -p "..."`）：** 不涉及 `herdr`，见[无头 `-p` 运行](#无头--p-运行)。
  - **工具子命令**（`acp`、`models`、`mcp`、`help`、`--version` 等）、不带 `-p` 的非交互运行，以及 `AGY_FIXPACK_BYPASS=1`：直接交给真正的 `agy`。

### `agy` CLI 与 Antigravity Desktop

`agy` 和 Antigravity Desktop 共用 `~/.gemini/config/`（`hooks.json` 与 `rules/`），所以 Tier 1 的大部分功能两边都生效：

| 功能 | `agy` CLI | Antigravity Desktop / IDE | 说明 |
| :--- | :---: | :---: | :--- |
| 输出过滤（`PreToolUse` overwrite + `PostToolUse`） | 支持 | 预期支持（共用 `hooks.json`，未重新实测） | |
| 权限门禁 + 可选 L2 裁判（`PreToolUse`） | 支持 | 预期支持（共用 `hooks.json`，未重新实测） | 可单独关闭 `auto-approve` |
| 规则文件与收尾护栏（`Stop`） | 支持 | 支持 | 共用规则与 Hook 注册表 |
| 状态栏（`settings.json statusLine`） | 支持 | 不适用 | 仅 CLI |
| Tier 2（压缩上限、保活、`agy-shim`） | 支持 | 不适用 | 依赖 `herdr` 或 CLI 包装层 |

---

## 状态栏

`agy-fixpack` 把 agy 的 `statusLine` 命令设为一个小型格式化脚本：随终端宽度（`>=110`、`80–109`、`<80` 列）调整排版，遵守 `NO_COLOR`，并按你的压缩上限计算上下文占比（关闭自定义上限时，按 agy 自己的上下文窗口计算）。

**宽屏（`>= 110` 列，2 行）：**
```text
Gemini 4 Neon (High) · ████░░░░░░ 184k/400k (46%)
Cache 88% (day 91%) · Today 1.2M tok · Gem-5h 71% (2h19m) · Gem-wk 32% (4d) · 3P-5h 100% · Tier2: KA 195s
```

**中等宽度（`80–109` 列，2 行精简）：**
```text
G4 Neon·H · ████░░░░ 184k/400k (46%)
Cache 88% · Today 1.2M tok · Gem-5h 71% · Gem-wk 32% · KA 195s
```

**窄屏（`< 80` 列或 `preset=compact`，1 行）：**
```text
G4 Neon·H · ███░░░ 184k/400k (46%) · 88% cache · Gem-5h 71%
```

`Cache` 是本会话的缓存命中率，`day` 是当天的，都按每次模型请求累计：命中缓存的输入 token 除以全部输入 token，数据来自 agy 在每次请求结束后给出的用量（`context_window.current_usage`）。Gemini 4 每次请求末尾大约 2k token 不进缓存，所以缓存情况相同时，小会话的命中率会比大会话低。状态栏不显示每秒 token 数：agy 只在请求结束后才给用量，不提供请求耗时，而且输出 token 里包含看不见的思考部分。

可配置项：`preset=compact|balanced|full`、`stackWithDefault`、`showDailyStats`、`showQuota`、`showTier2Status`。Tier-2 徽标来自守护进程本身：没有近期心跳时显示 `Tier2: offline`；在 herdr 窗格里、守护进程还没来得及接管时显示 `syncing…`（守护进程会在下一轮巡检接管 herdr 里所有的 agy 窗格）；守护进程在运行但 agy 不在 herdr 窗格里时显示 `not managing this pane`；否则显示保活状态（`KA 195s` / `KA 120s` / `KA off(cold)`，或不发心跳的原因：`KA <min`、`KA max`、`KA n/a(model)`——保活只针对 Gemini 4 和 Claude——、压缩后到下一次模型回复之前的 `KA done(compacted)`，以及 agy 显示模型转圈提示超过两分钟时的 `KA paused(busy)`）。

---

## 工作原理

每个部分为什么这样设计，见 [`docs/design-ideas.zh-CN.md`](docs/design-ideas.zh-CN.md)（[English](docs/design-ideas.md)）。

### Tier 1

- **输出过滤（`<= 7.9 KB`）。** 对权限门禁已判为 L1 安全的高噪命令，`PreToolUse` Hook 会把它改写成一条明文语句：`node '<cli-filter.mjs>' --cap-bytes N --cmd '<命令>'`。过滤器去掉 ANSI 和进度条噪声，保留报错行和退出码，在 agy 把输出落盘之前直接内联返回。命令保持明文，是因为 agy 自己的云端安全监控会把编码过的命令判为混淆。agy 会在终端沙箱之外执行被 Hook 改写的命令，所以 setup 会加一条匹配这条过滤语句的受管 `permissions.allow` 规则（卸载时移除）。灰区命令、管道、重定向和交互式命令都不会被改写。默认只过滤不运行仓库代码的搜索和状态类命令（`rg`、`grep`、`fd`、`tree`、`git log/blame/grep/shortlog`、`docker ps/images/inspect`、`kubectl get/describe`）。`git status` 不过滤：它的输出本来就短，而 agy 的云端安全监控会把经过过滤脚本执行的命令标记出来。构建、测试、安装和 lint 命令（`npm test`、`cargo build`、`pytest`、`make`、`eslint` 等）只有设置 `wrapBuildCommands=true` 后才会被过滤（setup TUI：命令输出精简）。开启后它们会在 agy 的终端沙箱之外以你的全部用户权限运行，其中也包括仓库里的代码（npm scripts、postinstall、`build.rs`、`conftest.py`、Makefile），所以只在你信任的仓库中开启。Windows 上退出码非零时还会额外输出 `[agy-fixpack: exit code N]`，因为 PowerShell 会把原生退出码压成 0/1。
- **权限门禁（L0–L3）。** 按 agy 实际处理 `PreToolUse` 返回值的方式实现（已用真机探针确认）：`allow` 是中立值，决定权留给 agy 自己的 Agent Mode / 工具权限策略；`auto_approve` 才是放行；多个 Hook 取最严格的结果。Shell 命令按方言解析（Linux/macOS 上是 bash/zsh，Windows 上是 PowerShell 5.1 / 7 和 `cmd /c`），规则看的是真正执行的命令，而不是引号里的文字或搜索关键词。
  - **L0（`deny`）**——少量红线：删除根目录、home 或系统目录，格式化磁盘与关机，提权（`sudo`、`runas`、`Start-Process -Verb RunAs`；提示里会给出完整命令，由你自己执行），下载即执行（`curl | sh`、`iwr | iex`、`Invoke-Expression`），`-EncodedCommand`，`git push --force` / `+refspec` / `--mirror`，读取宿主机凭据（`~/.ssh`、`~/.aws`、`~/.gnupg`、云服务与 agent 的 OAuth 令牌，包括经 symlink 和通配符的访问），云元数据 SSRF 和 `LD_PRELOAD`。
  - **L1（`auto_approve`）**——日常开发：工作区内的读取、搜索与编辑，常见工具链的测试/构建/lint，安装清单中已声明的依赖，本地可逆的 git 操作，删除可再生成的构建产物，写入 agent 自己的 artifact 目录，以及工作区外的非敏感读取。`invoke_subagent` 也自动放行。
  - **灰区**——其余所有调用，例如读取 `.env`、修改 Hook/CI/`AGENTS.md`、`git reset --hard`、运行工作区脚本、安装新包、带请求体的网络请求。L2 关闭时交给 agy 自己的策略（`allow`）。L2 开启时，由一个看不到模型推理和工具输出的两阶段分类器（`src/hooks/agy-judge-prompt.mjs`）放行、拒绝，或交给你选的 **L3**（`ask` 或 `deny`）。
  - 可以用 `allowCommandPrefixes` / `excludeCommandPrefixes` 添加自己的命令前缀（按 token 精确匹配），只从用户全局 `config.json` 读取，不读仓库里的配置。每次决定都会连同所在层记录到 `<state>/debug/events.jsonl`。agy 的 `toolPermission: "strict"` 和管理员强制的审查策略优先于 Hook 的放行（`doctor` 会提示）。
- **状态栏。** 约每 300 ms 读取 agy 的实时 token 与分池配额数据（`Gem-5h`、`Gem-wk`、`3P-5h`、`3P-wk`，当前模型的池排在最前），按会话累计增量，避免刷新时重复计数，并按终端宽度折叠。
- **规则与收尾护栏。** 规则文件要求 agent 用一行简短说明汇报进度（不展开折叠的工具日志）。可选的收尾护栏会在 agy 带着未提交改动准备结束时运行验证命令（`verifyCmd=auto` 会识别 `package.json` 的 `test`、cargo、go、pytest 或 `make test`；pytest 用项目 `.venv` 里的 Python，uv 项目用 `uv run`），只改了文档或图片时不运行，命令超过 `timeoutSec`（默认 110 秒）还没结束时不拦截（慢不等于失败），每轮用户输入最多打回 3 次，重试没有进展时提前放行，并把每次决定记录到 `<state>/debug/events.jsonl`。

### 压缩

压缩由 agy 自己完成，并在同一个会话里记下一条 `CHECKPOINT`：会话 ID 不变，界面历史保留，摘要借用热的前缀缓存生成。agy-fixpack 只改变压缩的时机，并补上 agy 摘要里缺的内容：

- **你的上限。** agy 从 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 读取压缩阈值（token 数、`800K` 或 `80%`；见 `agy changelog` 的 1.5.15）。包装层在它启动的 agy 进程上把这个变量设为 `contextCap`（`30k–450k`，默认 `400k`），交互模式和 `-p` 都一样。你的 shell、系统环境和 herdr server 都不会被改动。不经过包装层或 `agy-shim` 直接运行的 `agy`，按 agy 的默认时机压缩（`doctor` 会提示这一点）。
- **每次压缩后补回工作区状态。** agy 的摘要会列出你的请求、工作进度、子 agent 和后台任务，但不包含工作区的情况。`PreInvocation` Hook 发现新的 `CHECKPOINT` 后，会在下一次模型调用前注入一条系统消息：`git status`、`git diff --stat`、压缩前改过的文件、近期失败的命令，以及摘要里没有原样引用的你的近期原话，并注明这些是已核实的事实，模型不必再去确认。这对 `/compact` 和 agy 自己的压缩同样有效，不需要守护进程。
- **关闭后**（`feature config compaction --set enabled=false`）：agy 按自己的默认时机压缩，状态栏按 agy 的上下文窗口计算。

### 无头 `-p` 运行

`agy -p` 不需要 `herdr`。包装层带上你的上限启动一次真正的 agy，agy 在运行中按需压缩（实测：一轮里压缩两次，会话 ID 不变，答案正确）。`-p` 模式下 agy 无法询问你，所以需要确认的调用除非被 L1 或 L2 裁判放行，否则会被拒绝。

### 缓存保活

- 上下文超过 `120k` 时，按模型选择间隔（Gemini 4 `195s`，Claude `270s`）向空闲会话发轻量保活请求，计时以最近一次真实模型请求为起点。某次保活没命中缓存，这段空闲期内间隔缩短到 `120s`；在 `120s` 下仍未命中，就停止保活，直到你下一次发消息。每段空闲期最多 `maxPingsPerIdle`（默认 5）次。
- **Idle-to-Compact**（可选，默认关闭；`compactOnMaxPings`）：保活用完最后一次后，如果你再过一个间隔仍未回来，守护进程会输入一次 agy 原生的 `/compact`（输入框有草稿时不会输入）并等待它的 `CHECKPOINT`，这样你回来时不用重新读入整段上下文。如果保活因缓存已冷提前停止（`KA off(cold)`），则立即压缩，不再多等一个间隔：已经没有热缓存可等了。压缩之后，在模型再次回复之前，保活和 Idle-to-Compact 都不会再动作：这时没有新内容可压，新的前缀也还没有进缓存。
- 保活请求就是普通的一轮对话：agy 会在界面上显示 `[AGY_FIXPACK_KEEPALIVE:…] Reply exactly: OK` 和模型回复的 `OK`，也会写进会话记录，因为 agy 没有隐藏输入的通道。agy 的压缩摘要里可能提到它们；压缩后补回的消息不会引用它们。
- 心跳按距离上一次模型请求的时间来计，不看 herdr 报的状态。agy 会把运行超过约 10 秒的命令转到后台任务；后台任务（或子 agent）运行期间，herdr 一直把窗格报成 `working`，但模型其实已经结束这一轮、只是在等。到了保活间隔，保活照样给这样的窗格发心跳（实测：心跳立刻得到回复，后台任务继续运行）。agy 显示模型转圈提示（`Working...`）时绝不输入：这时输入的消息要等当前这一步结束，而且会并进正在进行的任务。这种状态超过两分钟时，状态栏显示 `KA paused(busy)`。
- 保活、Hook 和守护进程只作用于 `agy` 会话。

---

## 快速开始

### 环境要求
- [Bun](https://bun.sh/)（`>= 1.4`）与 [Node.js](https://nodejs.org/)（`>= 20`）
- Google Antigravity CLI（`agy`）
- 可选，交互式会话使用 Tier 2 时需要：[`herdr`](https://github.com/herdrdev/herdr)（`hc`）

### 1. 克隆并注册
```bash
git clone https://github.com/beforetheflood/agy-fixpack.git
cd agy-fixpack
bun install
bun link   # 把 `agy-fixpack` 加到 PATH（也可以用 `bun run <script>`）
```

所有命令都会跟随系统语言显示中文或英文，可用 `--lang zh|en` 或 `AGY_FIXPACK_LANG=zh|en` 指定。

### 2. Tier 1：安装与体检
```bash
# 全屏配置面板（分页、内联编辑、预设、中英切换、保存/卸载）
agy-fixpack setup

# 非交互安装（--preset unattended | tier1-only | minimal）
agy-fixpack setup --preset unattended --yes

# 检查工具链、状态栏、agy-shim 的 PATH 顺序、自定义 agent 4 倍计费、缓存留存、安全告警、
# 受管 Hook 缺失、守护进程未运行、L2 裁判不可达以及 toolPermission=strict
agy-fixpack doctor
```

### 3. Tier 2：通过包装层运行 agy
```bash
# 参数和子命令与 agy 相同
agy-fixpack agy
agy-fixpack agy -p "修复失败的测试并总结改动"

# 可选：让直接输入的 `agy` 也走包装层
agy-fixpack feature install agy-shim

# 设置压缩上限（30k–450k，默认 400k）
agy-fixpack feature config compaction --set contextCap=320000

# 开启 Idle-to-Compact
agy-fixpack feature config keepalive --set compactOnMaxPings=true

# 手动运行守护进程（通常由 `agy-fixpack agy` 自动启动）
agy-fixpack daemon
agy-fixpack daemon --once --json

# 查看、停止或重启后台守护进程
agy-fixpack daemon status
agy-fixpack daemon restart
```

运行中的守护进程会一直使用它启动时的代码。`setup`、在 setup TUI 里保存，以及 `feature install/uninstall` 都会自动重启正在运行的守护进程，所以 `git pull` 之后重新跑一次 setup 就够了；也可以直接运行 `agy-fixpack daemon restart`。改配置不需要重启：守护进程每轮巡检都会重新读 `config.json`。

重启 herdr（`hc server restart`）会断开所有已连接的窗格。你在 herdr 里自己开的窗格，agy 仍在运行，用 `hc attach <窗格>` 重新连回去；包装层从普通终端开的窗格，会随终端断开而结束。请在普通终端里重启，不要在 agy 窗格里或让 agent 用命令去重启：herdr server 会把它自己的环境（例如 agy 工具命令里的 `TERM=dumb`）传给之后启动的每个窗格。

---

## 功能列表

每个功能都可以单独查看、安装、配置和移除：

```bash
agy-fixpack feature list
agy-fixpack feature install <功能ID>
agy-fixpack feature config <功能ID> --set key=value [--set key2=value2]
agy-fixpack feature uninstall <功能ID>
```

| 功能 ID | 层级 | 默认（`unattended`） | 主要参数（`--set`） |
| :--- | :---: | :---: | :--- |
| `statusline` | T1 | 开 | `preset=compact\|balanced\|full`、`stackWithDefault`、`showDailyStats`、`showQuota`、`showTier2Status` |
| `output-filter` | T1 | 开 | `enabled=true\|false`、`capBytes=7900`（`512–65536`）、`wrapBuildCommands=false`（需手动开启；开启后构建/测试命令在 agy 沙箱之外运行） |
| `auto-approve` | T1 | 开 | `mode=smart-pretooluse-gate\|herdr-skip-perms-blacklist\|unchanged`；可选 L2 裁判与 L3 兜底：`llmJudge`、`judgeBaseUrl`、`judgeModel`、`judgeApiKeyEnv`、`judgeReasoningEffort`、`judgeFallback=ask\|deny`、`judgeTimeoutMs`、`judgeCacheTtlSec`、`judgeStage2ReasoningEffort`；前缀规则 `allowCommandPrefixes` / `excludeCommandPrefixes`（用 `;` 分隔） |
| `rules` | T1 | 开 | `target=global-rule\|project-rule\|fenced-agents-md`、`fastIo`、`unattendedDiscipline`、`narrateProgress` |
| `stop-guard` | T1 | 关 | `enabled=true\|false`、`verifyCmd=auto\|<命令>\|""`、`timeoutSec=110`（10–600） |
| `session-binding` | T1 | 开 | `enabled=true\|false`（读取 `HC_TERMINAL_ID` 与 `HERDR_PANE_ID`；在 `SessionStart` 和每次模型调用前运行，恢复的会话也能绑定；忽略子 agent） |
| `agy-shim` | T2 | 关 | `enabled=true\|false`（在 PATH 最前面放一个名为 `agy` 的包装器） |
| `compaction` | T2 | 开 | `enabled=true\|false`、`contextCap=400000`（`30000–450000`；作为 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 交给 agy）。同时安装压缩后补回状态的 Hook。 |
| `keepalive` | T2 | 开 | `enabled=true\|false`、`intervalsSec=195`、`maxPingsPerIdle=5`、`minTokensRoi=120000`、`compactOnMaxPings=false`（Idle-to-Compact） |
| `safety-monitor` | T2 | 开 | `enabled=true\|false`（`429` 突发、静默消耗 token、脱敏的云端安全日志） |

---

## 卸载

```bash
agy-fixpack uninstall
```

卸载会停止守护进程、关闭 Tier 2，把 `hooks.json`、`settings.json` 和 `AGENTS.md` 逐字节还原到安装前的状态（如果你安装后换成了自己的 `statusLine`，会保留你的），只移除 `agy-fixpack-*` Hook 和受管规则块，删除 PATH 包装器，并删除 setup 新建且已恢复为空的配置文件。你自己的 Hook 和其他工具的配置不受影响。

---

## 跨平台支持

目标平台：**Windows 11（`x64`）**、**Ubuntu Linux（`24.04 x86_64`）** 和 **macOS（`Darwin arm64`）**。Linux 和 Windows 已在真实 `agy` CLI 上做过端到端测试；macOS 还没有在真机上测过，只有单元测试覆盖。详见 [`docs/verification.md`](docs/verification.md)。

Windows 上的细节：
- `agy-shim` 会安装 `agy.ps1` 和 `agy.cmd`，并修改 `HKCU\Environment` 中的用户 `PATH`，不会把 `%VAR%` 形式的条目展开。多行 `-p` 提示请在 PowerShell 中使用，`cmd.exe` 的 `%*` 传不了换行。
- Hook 和状态栏命令都不加引号写入，因为 agy 通过 `cmd.exe /c` 运行它们，带引号的路径在那里会出错：含空格的路径改用 8.3 短路径；系统关闭了 8.3 短名时，在状态目录里生成一个小的启动脚本。
- 后台进程启动时不弹出控制台窗口；守护进程在 `herdr` 给每个窗格分配的 Windows 作业对象之外启动，关闭窗格不会结束它。

### 延伸阅读
- [`docs/design-ideas.zh-CN.md`](docs/design-ideas.zh-CN.md)（[English](docs/design-ideas.md)）——各部分为什么这样设计
- [`docs/verification.md`](docs/verification.md)——哪些经过真实测试、哪些只有单元测试
- [`docs/research/README.md`](docs/research/README.md)——调研笔记
  - [`why-not-alternatives.md`](docs/research/why-not-alternatives.md)——为什么不用 ACP、Desktop 2.0、Python SDK、改 `.db`、`/btw` 或 MCP 输出包装
  - [`compaction-benchmarks.md`](docs/research/compaction-benchmarks.md)——原生 `/compact` 与早期 `agy-fixpack` 交接方案的对比（历史资料）
  - [`cache-ttl-study.md`](docs/research/cache-ttl-study.md)——缓存存活实测与保活设计

---

## 致谢

以下项目的思路影响了 `agy-fixpack`（没有复制它们的代码）：

- **[`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)**（MIT）——让工具输出保持在 agy 内联上限以内；快速的 `SessionStart` 工作区绑定。
- **[`zou172866/Antigravity-agy-dart`](https://github.com/zou172866/Antigravity-agy-dart)**（MIT）——从日志中提取失败行、安全监控、Gemini 4 缓存重算成本模型。
- **[`oil-oil/agy-fast-io`](https://github.com/oil-oil/agy-fast-io)**（MIT）——给 agent 的简洁 I/O 规则。
- **[`onkarbadve/agy-auto`](https://github.com/onkarbadve/agy-auto)**（MIT）——分层的 `PreToolUse` 审批门禁。
- **[`wjgoarxiv/litgravity`](https://github.com/wjgoarxiv/litgravity)**（MIT）——工作流护栏。
- **[`anomalyco/opencode`](https://github.com/anomalyco/opencode)**（MIT）——会话记录的渐进降级和 7 段摘要结构。
- **[`openai/codex`](https://github.com/openai/codex)**（Apache-2.0）——压缩时逐字保留用户的近期消息。
- **[`herdrdev/herdr`](https://github.com/herdrdev/herdr)**（MIT）——Tier 2 交互式会话所用的终端复用器。

许可证说明和明确排除的项目见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

---

## 开源协议

[MIT](LICENSE)
