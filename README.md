<p align="right">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

# agy-fixpack

**An all-in-one, decoupled reliability suite for Google Antigravity CLI (`agy`).**

`agy-fixpack` brings a configurable **400k context cap with lossless 4-layer compaction**, **compact 7.9 KB command-output filtering**, **smart unattended safety & permission gates**, **closed-loop prompt-cache keepalive**, **subagent & cloud safety guards**, and an **optional web, desktop, and mobile UI powered by [Ovis](https://github.com/devswha/ovis)** — while leaving Claude Code, Codex, OpenCode, Pi, and plain shells completely untouched.

---

## Why `agy-fixpack`?

Running Google Antigravity CLI (`agy`) on long or unattended engineering tasks runs into five recurring pain points:

1. **Unbounded 1M context drift & flaky manual `/compact`**: Native auto-compaction waits until ~506k tokens, cannot be capped at 400k, and manual `/compact` can occasionally respond as normal chat instead of creating a checkpoint. `agy-fixpack` prepares a structured 4-layer handoff early (at 340k) and resets cleanly at 400k while preserving exact git state, commands, errors, and recent user instructions.
2. **Verbose test/build logs spilling to disk**: Large outputs (>10 KB) spill to temporary files, forcing extra model turns just to read them. `agy-fixpack` transparently trims noisy command output down to **7.9 KB** inline with failure lines highlighted and exact exit codes preserved — with **zero** extra tool schemas loaded at startup.
3. **All-or-nothing permissions**: Running fully unattended with `--dangerously-skip-permissions` exposes `~/.ssh`, `.env`, and git history, while default prompts stall automation. `agy-fixpack` provides a 3-layer permission gate that blocks credential/destructive actions, auto-approves safe workspace reads and verification commands, and pauses only on grey-zone actions.
4. **Idle prefix-cache expiration**: Waiting a few minutes for builds, reviews, or user input lets the implicit prompt cache go cold. `agy-fixpack` uses model-aware closed-loop keepalive (**195s** for Gemini 4, **270s** for Claude, adapting to **120s** on miss and stopping automatically if cold) only above **120k** tokens.
5. **Quota & loop traps**: Custom agent definitions that trigger a 4x quota multiplier, dynamic hook output that invalidates prefix caches on Turn 0, runaway subagents up to 1M tokens, and infinite completion retries quietly drain quota. `agy-fixpack doctor` catches these up front, and built-in guards enforce 340k/400k subagent limits and bounded stop checks.

---

## Three Decoupled Tiers

Use only what you need — each tier works independently:

```mermaid
flowchart LR
    T1["Tier 1: Standalone agy CLI<br/>Hooks, Rules, Output Filter,<br/>Permission Gate, Doctor"]
    T2["Tier 2: Headless herdr Daemon<br/>400k Compaction, 340k Precompute,<br/>Closed-Loop Keepalive, Cloud Safety"]
    T3["Tier 3: Optional Ovis UI<br/>Web / Desktop / iOS & Android,<br/>Multi-Gen Stream, Explorer & Diffs"]

    T1 -->|"Zero daemon or UI required"| AGY["Plain agy CLI"]
    T1 -->|"Adds session binding"| T2
    T2 -->|"Optional: agy-fixpack ovis install"| T3
```

| Tier | What You Need | What You Get |
| :--- | :--- | :--- |
| **Tier 1 — Standalone CLI** | `agy` + Node.js 20+ + Bun | Active 7.9 KB command output filter, 3-layer smart permission gate, 340k/400k subagent guard, bounded stop guard, isolated workspace/global rules, and `doctor` diagnostics. Works in any terminal with zero background daemons. |
| **Tier 2 — Headless Daemon** | Tier 1 + [`herdr`](https://github.com/herdrdev/herdr) (`hc`) | Background `agy-fixpack daemon` monitoring live `agy` sessions: automatic 340k precompute + 400k 4-layer compaction, model-aware closed-loop cache keepalive, and cloud safety log monitoring — zero web UI required. |
| **Tier 3 — Optional Ovis UI** | Tier 2 + `agy-fixpack ovis install` | Downloads upstream `devswha/ovis`, installs the lightweight 5-file plugin integration, and builds a full browser/Electron/mobile workspace: live 400k HUD, invisible keepalive filtering, seamless multi-generation conversation view across `/clear` resets, VS Code-style Explorer/Search/Changes sidebar, Quick Open (`Alt+P`), and Settings modal. |

---

## Quick Start

### Prerequisites
- [Bun](https://bun.sh/) (`>= 1.4`) and Node.js (`>= 20`)
- Google Antigravity CLI (`agy`)
- Optional for Tier 2 & Tier 3: [`herdr`](https://github.com/herdrdev/herdr) (`hc`), `git`, and `ripgrep` (`rg`)

### 1. Install & Link the CLI
```bash
git clone https://github.com/beforetheflood/agy-fixpack.git
cd agy-fixpack
bun install
bun link   # exposes `agy-fixpack` globally (or run via `bun run ...`)
```

> **Automatic Language Detection (English / 简体中文):** Every CLI command automatically matches your OS/terminal locale (`en` or `zh`), and you can override it anytime with `--lang zh`, `--lang en`, or `AGY_FIXPACK_LANG=zh|en`.

### 2. Tier 1 — Interactive Setup, Per-Feature Control & Doctor
```bash
# Guided setup wizard (Unattended Recommended, Minimal, or Custom per-feature)
agy-fixpack setup

# Non-interactive unattended recommended preset
agy-fixpack setup --preset unattended --yes

# Inspect environment, custom-agent quota traps, Turn-0 token budget & cache survival
agy-fixpack doctor

# Manage or configure any individual feature independently
agy-fixpack feature list
agy-fixpack feature install output-filter
agy-fixpack feature config keepalive --set enabled=true
agy-fixpack feature uninstall stop-guard
```

### 3. Tier 2 — Headless Background Daemon (No Browser Required)
```bash
# Monitor live herdr (`hc`) agy panes continuously
agy-fixpack daemon

# Run a single check tick (great for cron or verification)
agy-fixpack daemon --once --json
```

### 4. Tier 3 — Optional Ovis Web, Desktop & Mobile UI
`agy-fixpack` contains **zero** upstream Ovis source code. When you want the full visual UI, install Ovis on demand:
```bash
# Clones pinned upstream devswha/ovis, applies the 5-file plugin patch, and builds
agy-fixpack ovis install

# Start the Ovis server (available on desktop browser, Electron, iOS & Android)
agy-fixpack ovis start

# Check status, pull updates, or revert cleanly
agy-fixpack ovis status
agy-fixpack ovis update
agy-fixpack ovis uninstall
```

---

## Independent Features (`agy-fixpack feature`)

Every capability can be installed, configured, or removed individually via `agy-fixpack feature <list|install|uninstall|config> <id>`:

| Feature ID | Tier | Default (`unattended`) | What It Does |
| :--- | :---: | :---: | :--- |
| `session-binding` | T1 / T2 | Enabled | Instant zero-polling session binding between `agy` and `herdr` panes. |
| `output-filter` | T1 | Enabled | Compresses noisy test/build/git output to **7.9 KB** inline with failure highlights and exact exit codes (0 startup token cost). |
| `auto-approve` | T1 | Enabled | 3-layer permission gate: hard-denies credentials, symlinks, destructive commands & metadata URLs; fast-allows safe reads/tests; asks on grey zones. |
| `rules` | T1 | Enabled | Writes concise workflow rules to `~/.gemini/config/rules/agy-fixpack.md`, `.agents/rules/agy-fixpack.md`, or a fenced section in `AGENTS.md`. |
| `subagent-guard` | T1 | Enabled | Warns subagents at **340k** tokens and terminates runaway subagents cleanly at **400k**. |
| `stop-guard` | T1 | Optional | Prevents premature completion when tracked files have failing checks, with a 3-retry cap and automatic stall release when no files change. |
| `compaction` | T2 / T3 | Enabled | 340k background precompute + 400k 4-layer handoff (`in-session-cached`, sandboxed `agy-cli`, or `openai-compatible` summarizer) + seamless multi-gen UI view. |
| `keepalive` | T2 / T3 | Enabled | Model-aware closed-loop cache warmer (`195s` Gemini 4 / `270s` Claude -> `120s` fallback -> cold abort, max 5 pings/idle, `>= 120k` ROI). |
| `safety-monitor` | T2 / T3 | Enabled | Detects `429` bursts, silent token burns, and Antigravity safety-log warnings (`sir_flash_lite` cliff & burst alerts) with credential redaction. |

> **Strict Agent Isolation:** All daemon, hook, and UI integrations apply **exclusively** to `agy` sessions. Claude Code, Codex, OpenCode, Pi, and plain shell panes are never modified or pinged.

---

## Visual Tour (Optional Ovis UI)

Real full-window captures (`1440×900` dark theme) from the optional Tier 3 Ovis integration:

<p align="center">
  <img src="docs/screenshots/01-agy-pane-hud.png" alt="Live agy pane showing the compact Context Control Bar with 400k token progress, generation badge, cache hit rate, and 195s keepalive status" width="820">
  <br>
  <em>Context Control Bar on an active <code>agy</code> pane: 400k token gauge, cache hit rate, generation counter, and one-click Compact / Precompute / Warm controls.</em>
</p>

<details>
<summary>More screenshots: Non-agy isolation, Explorer/Search/Diff sidebar, Quick Open, and Settings modal</summary>

| | |
| :---: | :---: |
| ![Plain shell pane with agy-fixpack controls completely hidden](docs/screenshots/02-non-agy-shell-pane-hidden.png)<br><sub>**Strict Isolation:** Switching to a plain shell (or Claude/Codex) pane hides every `agy-fixpack` control and shortcut.</sub> | ![Explorer sidebar with Git status badges opening a file without overlapping the viewer](docs/screenshots/03-sidebar-explorer-fileviewer.png)<br><sub>**Workspace Explorer:** Lazy folder tree with Git badges opening directly into Ovis's syntax-highlighted File Viewer.</sub> |
| ![Full-text Search jumping to an exact highlighted line](docs/screenshots/04-sidebar-search-line-jump.png)<br><sub>**Global Search (`Alt+Shift+F`):** Grouped matches jump straight to the exact `:line` in the File Viewer.</sub> | ![Changes tab opening native Diff Viewer](docs/screenshots/05-sidebar-changes-repodiff.png)<br><sub>**Git Changes:** Inspect staged and unstaged changes side-by-side in Ovis's native Diff Viewer.</sub> |
| ![Quick Open fuzzy file finder](docs/screenshots/06-quickopen-alt-p.png)<br><sub>**Quick Open (`Alt+P`):** Fuzzy file switcher that never steals keystrokes from the terminal.</sub> | ![Settings Modal — Modules Tab](docs/screenshots/07-config-modal-modules-applied.png)<br><sub>**GUI Installer:** Pick presets, summarizer modes, or individual features with live install & uninstall.</sub> |
| ![Settings Modal — Runtime Tab](docs/screenshots/08-config-modal-runtime-tab.png)<br><sub>**Runtime Tuning:** Adjust 400k cap, precompute lead, keepalive cadence, and custom API endpoints in real time.</sub> | |

</details>

---

## Clean Uninstall

Removing `agy-fixpack` leaves zero leftover hooks, rules, or host patches:

```bash
# Remove all agy-fixpack hooks and managed rules (your own hooks and AGENTS.md prose stay intact)
agy-fixpack uninstall

# If you also installed the optional Tier 3 Ovis UI
agy-fixpack ovis uninstall
```

---

## Deep Dives & Verification

- **Cross-OS & Browser Verification Report:** [`docs/verification.md`](docs/verification.md)
- **Research & Engineering Rationale:** [`docs/research/README.md`](docs/research/README.md)
  - [Why Not ACP, Desktop 2.0, Python SDK, or External Workarounds?](docs/research/why-not-alternatives.md)
  - [Native `/compact` vs. `agy-fixpack` 4-Layer Compaction Benchmarks](docs/research/compaction-benchmarks.md)
  - [Prefix-Cache TTL Study & Closed-Loop Keepalive Design](docs/research/cache-ttl-study.md)
- **Third-Party Notices & Licensing:** [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
- **License:** [MIT](LICENSE)
