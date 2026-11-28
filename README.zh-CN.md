<p align="right">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

# agy-fixpack

**专为 Google Antigravity CLI（`agy`）打造的一体化、三层解耦稳定性增强套件。**

`agy-fixpack` 为 `agy` 提供可控的 **400k 上下文上限与无损 4 层记忆压缩**、**7.9 KB 命令行输出自动精简**、**三层无人值守安全审批门禁**、**闭环前缀缓存保活**、**子代理与云端额度护栏**，以及**可选的 [Ovis](https://github.com/devswha/ovis) 桌面端 / 网页端 / 手机端可视化界面**——同时严格保证 Claude Code、Codex、OpenCode、Pi 与普通终端完全不受任何影响。

---

## 为什么需要 `agy-fixpack`？

在长时间或无人值守工程任务中，原生 `agy` CLI 存在五个常见痛点：

1. **1M 上下文失控膨胀 & 手动 `/compact` 偶发失效**：原生自动压缩要等到 ~506k tokens 才触发且无法改成 400k；实测手动 `/compact` 也有概率被模型当成普通对话回复而未生成压缩检查点。`agy-fixpack` 会在 340k 提前后台准备 4 层结构化交接，撞到 400k 时稳定重置并完整保留 Git 状态、历史命令、报错和最新用户原话。
2. **构建与测试日志超过 10 KB 就落盘**：大日志落盘后模型必须额外花一轮去读取文件。`agy-fixpack` 会透明地将高噪命令输出压缩到 **7.9 KB** 以内（提取失败关键行并严格保留原始退出码），且启动时 **零额外工具定义开销**。
3. **权限二选一困境**：裸跑 `--dangerously-skip-permissions` 会暴露 `~/.ssh`、`.env` 和 Git 历史，而默认审批又会频繁卡住自动化流程。`agy-fixpack` 的三层审批门禁会硬性拦截凭据与高危破坏操作、秒放安全只读与测试命令，仅在灰区操作时弹窗确认。
4. **等待构建或思考时前缀缓存过期**：空闲几分钟再继续，隐式前缀缓存往往已经冷掉。`agy-fixpack` 在上下文达到 **120k** 以上时按模型家族启用闭环保活（Gemini 4 默认 **195 秒**，Claude 默认 **270 秒**，未命中自动降级为 **120 秒**，冷启动失效即自动止损）。
5. **额度暗坑与死循环**：自定义 Agent 触发 4 倍额度消耗、动态 Hook 输出破坏首轮缓存、子代理失控跑到 1M 上下文、以及收尾阶段无限重试都会悄悄烧光配额。`agy-fixpack doctor` 可提前排查这些隐患，内置护栏也会在 340k/400k 自动约束子代理与收尾重试。

---

## 三层解耦架构

按需取用，每一层均可独立运行：

```mermaid
flowchart LR
    T1["Tier 1：纯命令行 CLI<br/>Hooks、规则、输出精简、<br/>智能审批、Doctor 体检"]
    T2["Tier 2：无头后台守护进程<br/>400k 压缩、340k 预计算、<br/>闭环缓存保活、云端安全监控"]
    T3["Tier 3：可选 Ovis 可视化界面<br/>网页 / 桌面 / iOS & Android、<br/>多代拼接、文件侧栏与 Diff"]

    T1 -->|"无需守护进程与界面"| AGY["原生 agy CLI"]
    T1 -->|"提供会话瞬时绑定"| T2
    T2 -->|"按需运行 agy-fixpack ovis install"| T3
```

| 层级 | 所需依赖 | 提供的能力 |
| :--- | :--- | :--- |
| **Tier 1 — 纯 CLI 套件** | `agy` + Node.js 20+ + Bun | 7.9 KB 命令行输出压缩、三层智能自动审批、340k/400k 子代理预算护栏、防卡死收尾门禁、隔离规则文件，以及 `doctor` 一键体检。无需常驻后台即可直接在任意终端使用。 |
| **Tier 2 — 无头守护进程** | Tier 1 + [`herdr`](https://github.com/herdrdev/herdr)（`hc`） | 通过 `agy-fixpack daemon` 在后台管理所有 `agy` 会话：自动 340k 预计算 + 400k 4 层压缩、闭环缓存保活、云端安全日志监控——完全不依赖网页或桌面 UI。 |
| **Tier 3 — 可选 Ovis 界面** | Tier 2 + `agy-fixpack ovis install` | 按需下载上游 `devswha/ovis`，打入仅 5 处宿主的极薄插件补丁并构建：提供 400k 实时 HUD、隐藏保活心跳、跨 `/clear` 多代对话无缝拼接、类 VS Code 资源管理器/全局搜索/Git Diff 侧栏、`Alt+P` 快速打开与图形化配置中心。 |

---

## 快速开始

### 环境准备
- [Bun](https://bun.sh/)（`>= 1.4`）与 Node.js（`>= 20`）
- Google Antigravity CLI（`agy`）
- 使用 Tier 2 / Tier 3 时需要：[`herdr`](https://github.com/herdrdev/herdr)（`hc`）、`git`，建议安装 `ripgrep`（`rg`）

### 1. 安装与注册命令
```bash
git clone https://github.com/beforetheflood/agy-fixpack.git
cd agy-fixpack
bun install
bun link   # 全局注册 `agy-fixpack` 命令（也可直接使用 `bun run ...`）
```

> **中英文自动切换：** 所有 CLI 命令都会根据系统语言环境自动切换简体中文或英文，也可随时通过 `--lang zh`、`--lang en` 或环境变量 `AGY_FIXPACK_LANG=zh|en` 手动指定。

### 2. Tier 1 — 向导安装、按功能独立管理与体检
```bash
# 交互式安装向导（支持“无人值守推荐”、“极简模式”及逐项自定义）
agy-fixpack setup

# 非交互一键安装“无人值守推荐”方案
agy-fixpack setup --preset unattended --yes

# 一键诊断环境、自定义 Agent 4x 额度陷阱、首轮 Token 预算与缓存留存率
agy-fixpack doctor

# 对任意单个功能进行独立查看、安装、配置或卸载
agy-fixpack feature list
agy-fixpack feature install output-filter
agy-fixpack feature config keepalive --set enabled=true
agy-fixpack feature uninstall stop-guard
```

### 3. Tier 2 — 无头守护进程（无需启动浏览器 UI）
```bash
# 持续托管 herdr (hc) 中的实时 agy 会话
agy-fixpack daemon

# 单次巡检并输出 JSON 摘要（适合 cron 或脚本调用）
agy-fixpack daemon --once --json
```

### 4. Tier 3 — 按需安装可选 Ovis 网页 / 桌面 / 手机端界面
本仓库**不包含**任何上游 Ovis 源码。需要可视化界面时，一条命令即可自动拉取、打补丁并构建：
```bash
# 自动克隆固定版本的 devswha/ovis、同步插件并应用 5 处极薄宿主补丁
agy-fixpack ovis install

# 启动 Ovis 服务（支持桌面浏览器、Electron 及 iOS / Android 客户端）
agy-fixpack ovis start

# 查看状态、同步上游更新或一键还原卸载
agy-fixpack ovis status
agy-fixpack ovis update
agy-fixpack ovis uninstall
```

---

## 可独立管理的功能清单（`agy-fixpack feature`）

每个功能都可通过 `agy-fixpack feature <list|install|uninstall|config> <功能ID>` 单独开启、调参或卸载：

| 功能 ID | 所属层级 | 推荐预设默认 | 功能说明 |
| :--- | :---: | :---: | :--- |
| `session-binding` | T1 / T2 | 开启 | 零轮询瞬时绑定 `agy` 会话与 `herdr` 终端窗格。 |
| `output-filter` | T1 | 开启 | 将高噪测试/构建/Git 输出透明压缩至 **7.9 KB** 以内，保留报错上下文与精确退出码（零首轮 Token 占用）。 |
| `auto-approve` | T1 | 开启 | 三层智能审批：硬拦截凭据、软链接逃逸、高危命令与云元数据 SSRF；自动放行安全读写与测试；灰区命令弹窗确认。 |
| `rules` | T1 | 开启 | 将精简工程规则写入 `~/.gemini/config/rules/agy-fixpack.md`、`.agents/rules/agy-fixpack.md` 或 `AGENTS.md` 受管围栏块。 |
| `subagent-guard` | T1 | 开启 | 子代理上下文达到 **340k** 时发出交接提醒，达到 **400k** 时安全熔断。 |
| `stop-guard` | T1 | 可选 | 拦截“改动代码后未跑通验证就提前收工”，内置最多 3 次重试上限与“无代码进展自动放行”。 |
| `compaction` | T2 / T3 | 开启 | 340k 后台预计算 + 400k 四层无损交接（支持会话内缓存摘要、沙盒化 `agy-cli` 与自定义 OpenAI 兼容接口）+ 多代对话拼接。 |
| `keepalive` | T2 / T3 | 开启 | 模型感知闭环保活（Gemini 4 `195s` / Claude `270s` → 未命中降为 `120s` → 冷掉自动中止，单次空闲最多 5 次，仅在 `>= 120k` 触发）。 |
| `safety-monitor` | T2 / T3 | 开启 | 监控 `429` 限流突刺、静默高消耗与官方安全日志异常（自动对日志中的密钥与 Token 进行脱敏）。 |

> **严格隔离原则：** 所有守护进程、Hook 与前端 UI 干预**仅对 `agy` 会话生效**，绝对不会触碰 Claude Code、Codex、OpenCode、Pi 或普通 Shell 终端。

---

## 可视化界面实拍（可选 Tier 3 Ovis 插件）

以下均为 `1440×900` 深色主题真实浏览器端到端实拍截图：

<p align="center">
  <img src="docs/screenshots/01-agy-pane-hud.png" alt="agy 会话顶部控制条：实时显示 400k 上下文进度、代际徽章、缓存命中率与 195s 保活状态" width="820">
  <br>
  <em><code>agy</code> 专属控制条：实时显示 400k 容量进度、缓存命中率、当前代际，以及一键压缩 / 预计算 / 保活 / 配置入口。</em>
</p>

<details>
<summary>展开查看更多实拍：非 agy 窗格完全隐藏、侧栏文件树/全局搜索/Git Diff、Alt+P 快速打开与图形化配置中心</summary>

| | |
| :---: | :---: |
| ![普通 Shell 窗格下 agy-fixpack 控件完全隐藏](docs/screenshots/02-non-agy-shell-pane-hidden.png)<br><sub>**严格隔离：** 切换到普通 Shell（或 Claude / Codex）窗格时，所有 `agy-fixpack` 控件与快捷键自动隐藏。</sub> | ![文件树与 Git 角标在原生文件预览器旁正常显示无遮挡](docs/screenshots/03-sidebar-explorer-fileviewer.png)<br><sub>**工作区资源管理器：** 懒加载目录树与 Git 状态角标，点击直接呼出 Ovis 原生代码预览器。</sub> |
| ![全局搜索精准跳转到高亮代码行](docs/screenshots/04-sidebar-search-line-jump.png)<br><sub>**全局内容检索（`Alt+Shift+F`）：** 按文件分组展示匹配结果，点击直达对应 `:line` 高亮行。</sub> | ![Git 变更列表打开原生 Diff 对比视图](docs/screenshots/05-sidebar-changes-repodiff.png)<br><sub>**Git 变更对比：** 浏览暂存与未暂存文件，直接调用 Ovis 原生双栏 Diff 视图审阅。</sub> |
| ![Alt+P 快速打开文件弹窗](docs/screenshots/06-quickopen-alt-p.png)<br><sub>**快速打开（`Alt+P`）：** 模糊搜索工作区文件，绝不抢占终端按键。</sub> | ![配置中心：模块选择与应用成功](docs/screenshots/07-config-modal-modules-applied.png)<br><sub>**图形化安装器：** 支持预设切换、摘要后端选择、单功能开关与一键应用/卸载。</sub> |
| ![配置中心：运行时参数标签页](docs/screenshots/08-config-modal-runtime-tab.png)<br><sub>**运行时热调：** 实时调整 400k 上限、预计算提前量、保活间隔与外部摘要 API 参数。</sub> | |

</details>

---

## 一键无痕卸载

卸载后不留任何冗余 Hook、受管规则或宿主补丁：

```bash
# 清理全部 agy-fixpack Hook 与受管规则（完整保留你原有的 Hook 与 AGENTS.md 正文）
agy-fixpack uninstall

# 如安装了可选 Tier 3 Ovis 界面，可同步干净还原宿主仓库
agy-fixpack ovis uninstall
```

---

## 深度技术报告与验证数据

- **三平台与浏览器端到端验证报告：** [`docs/verification.md`](docs/verification.md)
- **技术调研与实测专题：** [`docs/research/README.md`](docs/research/README.md)
  - [技术选型复盘：为什么放弃 ACP、Desktop 2.0、Python SDK 及外挂方案](docs/research/why-not-alternatives.md)
  - [原生 `/compact` 与 `agy-fixpack` 4 层压缩对比实测](docs/research/compaction-benchmarks.md)
  - [前缀缓存 TTL 实测分布与闭环保活状态机](docs/research/cache-ttl-study.md)
- **第三方开源致谢与协议声明：** [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
- **开源协议：** [MIT](LICENSE)
