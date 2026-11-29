<div align="center">

# agy-fixpack

**An all-in-one, 2-tier non-intrusive fixpack for Google Antigravity CLI (`agy`) — identical native CLI experience, upgraded reliability.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >=20](https://img.shields.io/badge/Node-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Bun >=1.4](https://img.shields.io/badge/Bun-%3E%3D1.4-f472b6.svg)](https://bun.sh/)
[![Platform: Windows | macOS | Linux](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-64748b.svg)](#cross-platform-support)

**English** | [简体中文](README.zh-CN.md)

</div>

---

> **100% Non-Intrusive · 100% Native `agy` Experience**
> - **Zero binary patching & zero config clobbering**: Built strictly on official Antigravity extension points and an optional outer wrapper. Your existing hooks, `AGENTS.md`, `settings.json`, and other agents (`claude`, `codex`, `opencode`, `pi`, plain shells) are never overwritten — and `agy-fixpack uninstall` reverts everything cleanly.
> - **Identical day-to-day CLI workflow**: Keep using your favorite terminal, IDE terminal, or `herdr` multiplexer with the exact same `agy` flags, slash commands, shortcuts, and exit codes — nothing to relearn.

**TL;DR** — `agy-fixpack` pairs a **zero-daemon Tier 1 suite** (responsive terminal status bar with per-pool quotas, 7.9 KB command output compression, L0–L3 whitelist-escalation permission gate + optional reasoning-blind & output-blind LLM judge, isolated rules with 1-line progress narration, bounded stop guard, and `doctor` diagnostics) with an **optional Tier 2 runtime** (customizable `100k–450k` 4-layer compaction, closed-loop prompt-cache keepalive, persisted cloud safety monitoring, headless `-p` compaction relay, and zero double-`herdr` nesting). Subagent context and compaction are left 100% native to `agy`.

---

## Why `agy-fixpack`?

| Pain Point in Stock `agy` | How `agy-fixpack` Solves It |
| :--- | :--- |
| **Late, unconfigurable compaction** (~506k auto-trigger; manual `/compact` can miss) | **Customizable `100k–450k` context cap** (default `400k`) with background precompute and lossless 4-layer handoff (`git` state, commands/errors, 7-section summary, 20k verbatim user tail, archive index). |
| **Noisy logs >10 KB spill to disk**, costing extra turns | **Transparent 7.9 KB output filter** highlights failure lines, strips progress-bar noise, preserves exact exit codes, and adds **0** startup tool-schema tokens. |
| **Permission extremes** (`--dangerously-skip-permissions` vs constant prompts) | **L0–L3 whitelist-escalation gate** hard-blocks catastrophic credentials/SSRF/destructive ops (L0), fast-allows safe workspace reads/tests (L1), optionally audits grey-zone calls with a reasoning-blind/output-blind LLM judge (L2), and falls back cleanly to `ask` or `deny` (L3). |
| **Idle prompt-cache expiry** during builds or review pauses | **Closed-loop cache keepalive** warms only above `120k` tokens (`195s` Gemini 4 / `270s` Claude, adapting to `120s` on miss and stopping cleanly if cold). |
| **Hidden quota & loop traps** (`#1890` 4× custom agents, Turn-0 taint, completion loops) | **`doctor` audit + bounded Stop guard** catch 4× custom-agent traps, Turn-0 cache busters, and persisted cloud safety alerts up front, and break infinite completion loops (while leaving subagent context 100% native to `agy`). |

---

## Clean 2-Tier Architecture

`agy-fixpack` is completely **frontend-agnostic** — use it in any terminal, IDE integrated terminal, or external multiplexer:

```mermaid
flowchart TB
    subgraph T1["Tier 1 — Native agy CLI Capabilities (Zero Background Daemon)"]
        SL["Responsive Status Bar HUD (settings.json statusLine)"]
        OF["7.9 KB Output Filter (0 startup tokens)"]
        AA["L0-L3 Whitelist-Escalation Permission Gate"]
        RL["Isolated Rules + 1-Line Progress Narration"]
        SG["Bounded Stop Guard (Subagents Stay 100% Native)"]
        DOC["Doctor Diagnostics, Safety Alerts & Cache-TTL Audit"]
    end

    subgraph T2["Tier 2 — Drop-In External Runtime (100% agy-Compatible)"]
        SHIM["agy-fixpack agy / Optional PATH Shim"]
        INHERDR["Inside herdr? Reuse Pane (Zero Double-Wrap)"]
        PLAIN["Plain Terminal? Auto-Host in herdr + Attach"]
        PRINT["Headless -p? Cap-Stop + 4-Layer Relay (No herdr)"]
        DAEMON["Background Daemon: 100k-450k Compaction, Keepalive, Safety"]
    end

    T1 --> AGY["Official Google Antigravity CLI (agy)"]
    SHIM --> INHERDR & PLAIN & PRINT
    INHERDR & PLAIN --> DAEMON
```

- **Tier 1 (Pure native `agy`)**: Installs cleanly via official `hooks.json`, `settings.json` (`statusLine`), and isolated rule files. Needs zero background processes.
- **Tier 2 (External runtime)**: Adds `agy-fixpack agy` (and optional `agy-shim` on `PATH`) plus `agy-fixpack daemon` for automatic `100k–450k` compaction, closed-loop keepalive, and cloud safety monitoring.
  - **Already inside `herdr`?** Reuses your active `herdr` terminal directly — **never** nests a second multiplexer layer.
  - **In a plain terminal?** Automatically starts `herdr` (`hc`) + the background daemon and attaches transparently (falls back to `agy` directly if `hc` is not installed).
  - **Running headless (`agy -p "..."`)?** Runs without `herdr`, enforces your `100k–450k` cap, runs 4-layer compaction between generations, and preserves `--conversation` / `-r` / `--resume` continuity.
  - **Utility subcommands (`acp`, `models`, `mcp`, `help`, `--version`, etc.) or `AGY_FIXPACK_BYPASS=1`**: Handed directly to the real `agy` binary untouched.

---

## Responsive Status Bar HUD (`statusline`)

`agy-fixpack` configures Antigravity CLI's official `statusLine` command with a zero-dependency formatter that adapts cleanly to terminal width (`>=110`, `80–109`, `<80` columns), respects `NO_COLOR`, and updates against your custom `100k–450k` cap:

**Wide terminal (`>= 110` cols — 2 lines):**
```text
Gemini 4 Neon (High) · ████░░░░░░ 184k/400k (46%) · 62.4 tok/s
Cache 88% (day 91%) · Today 1.2M tok · Gem-5h 71% (2h19m) · Gem-wk 32% (4d) · 3P-5h 100% · Tier2: Gen #1 · KA 195s
```

**Mid terminal (`80–109` cols — 2 compact lines):**
```text
G4 Neon·H · ████░░░░ 184k/400k (46%) · 62.4 tok/s
Cache 88% · Today 1.2M tok · Gem-5h 71% · Gem-wk 32% · Gen #1·KA 195s
```

**Narrow terminal (`< 80` cols or `preset=compact` — 1 crisp line):**
```text
G4 Neon·H · ███░░░ 184k/400k (46%) · 88% cache · Gem-5h 71%
```

Configurable options include `preset=compact|balanced|full`, `stackWithDefault`, `showTps`, `showDailyStats`, `showQuota`, and `showTier2Status`.

---

## Design Ideas (Why It's Built This Way)

Rather than a dry technical spec, here is the plain-English thinking behind the five core choices in `agy-fixpack`:

1. **Why a 2-Tier non-intrusive split instead of binary patching or ACP?**
   - Everything official `agy` extension points (`hooks.json`, `settings.json` `statusLine`, isolated rules) can handle lives in zero-daemon **Tier 1** — instant setup, byte-exact revert on uninstall. Only cross-session orchestration (custom-cap compaction, cache keepalive) sits in optional **Tier 2**, reusing your existing `herdr` pane with zero nesting or hosting plain terminals transparently so day-to-day `agy` usage feels completely native.
2. **Custom compaction: why 4 layers (L0–L3) instead of one LLM summary?**
   - Pure LLM summaries routinely drop exact modified paths, the last compiler error, or a strict constraint you just typed. We separate **programmatically extracted hard facts (L0)**, a **structured 7-section summary (L1)**, your **verbatim recent messages (L2)**, and the **raw transcript pointer (L3)**. Interactive compaction waits to confirm `/clear` actually rotated to a new session ID before delivering the handoff, while headless `-p` halts cleanly at your cap and relays across `--conversation` IDs. Just as importantly, we intentionally leave **subagent context and compaction 100% untouched** — cutting off a subagent without seamless handoff compensation would only degrade native reliability.
3. **7.9 KB output trimming: why transparent command wrapping instead of an MCP server?**
   - External MCP tools inject extra tool schemas into Turn 0 on every conversation. Instead, a lightweight `PreToolUse` hook transparently wraps noisy build/test commands on the fly, strips ANSI/progress clutter, prioritizes failure lines, stays below `agy`'s disk-spill threshold, and preserves exact exit codes on both POSIX and Windows PowerShell — with **zero** startup token overhead.
4. **L0–L3 permission gate: why whitelist-first with progressive escalation?**
   - All-auto is risky; prompting on every `git status` kills flow. We narrow **L0** hard-deny to genuinely catastrophic/credential/global-config actions, auto-allow safe routine workspace ops in **L1** (0 ms), and optionally let a **reasoning-blind & output-blind L2 LLM judge** (inspired by Claude Code Auto Mode — seeing only user intent + recent tool names/targets, never assistant thoughts or tool outputs) approve clearly aligned grey-zone calls. Anything not approved drops cleanly into **L3** fallback (`ask` for native human confirmation or `deny` for strict unattended runs).
5. **Closed-loop cache keepalive: why not a dumb periodic timer?**
   - Blind heartbeats burn quota once a cache actually expires. We warm only sessions above `120k` tokens using model-aware intervals (Gemini 4 / Claude), verify real cache-hit telemetry on every ping, tighten once to `120s` on a miss, and abort immediately if a cold miss persists.

---

## How It Works

`agy-fixpack` never modifies or binary-patches `agy`. Every capability is built on official Antigravity extension points and clean outer orchestration:

### 1. Tier 1 — Official Extension Points Only (Zero Daemon)
- **Inline Output Compression (`<= 7.9 KB`)**: A lightweight pre-command hook wraps noisy shell commands on the fly, strips progress-bar/ANSI clutter, keeps failure lines and the exact exit code intact, and returns the trimmed result inline before it can spill to disk — adding **0** extra tool definitions at Turn 0.
- **L0–L3 Whitelist-Escalation Permission Gate (+ Optional L2 LLM Judge)**: Every tool call flows cleanly through 4 tiers: **L0** hard-denies narrow catastrophic risks (`.env`, `~/.ssh`, symlink/junction escapes, cloud metadata SSRF, destructive commands, and active `~/.gemini/config/hooks.json` / `.git/hooks` tampering — never overridable); **L1** auto-allows verified safe workspace reads, edits, and verification commands in 0 ms; **L2 (optional, off by default)** audits escalated grey-zone calls with a fast, **reasoning-blind & output-blind** LLM classifier (modeled on Claude Code Auto Mode: fed only genuine user prompts + sanitized recent tool-call names/targets + workspace metadata + the single pending call, cached per intent, strictly fail-closed); **L3** applies your configurable fallback (`ask` for native human confirmation or `deny` for strict unattended runs).
- **Responsive Status Bar**: Plugs into Antigravity's native `statusLine` hook, reads live token and per-pool quota JSON (`Gem-5h`, `Gem-wk`, `3P-5h`, `3P-wk`, prioritizing the active model's pool) every ~300 ms, tracks monotonic per-session deltas locally (no double-counting) for daily totals and TPS, and folds automatically to fit your terminal width.
- **Guardrails & Rules**: Isolated rule files add concise 1-line progress narration (without expanding collapsed tool logs), while the optional `stop-guard` breaks infinite completion retries. Subagent context and compaction remain 100% natively managed by `agy`.

### 2. Tier 2 — 4-Layer Compaction (`100k–450k` Custom Cap)
Instead of waiting for native auto-compaction (~506k) or relying on a single lossy summary, Tier 2 watches session token telemetry passively, prepares a handoff early (default `60k` tokens before your cap), and resets cleanly with a **4-layer handoff**:

```text
┌──────────────────────────────────────────────────────────────────────┐
│ L0 · Deterministic State   Exact commands, errors, modified files,   │
│                            live `git status/diff`, subagent handles  │
├──────────────────────────────────────────────────────────────────────┤
│ L1 · 7-Section Summary     Goal, decisions, progress, blockers &     │
│                            next step (cached / sandboxed / API)      │
├──────────────────────────────────────────────────────────────────────┤
│ L2 · Verbatim User Tail    Up to 20k tokens of your latest messages  │
│                            kept word-for-word without paraphrasing   │
├──────────────────────────────────────────────────────────────────────┤
│ L3 · Raw Archive Pointer   Path to the full archived transcript for  │
│                            exact deep recall whenever needed         │
└──────────────────────────────────────────────────────────────────────┘
```

### 3. Tier 2 — Drop-In `agy` Routing (Zero Double-`herdr`)
When you run `agy-fixpack agy` (or enable the optional `agy-shim` on `PATH`), a thin 4-way router inspects how `agy` was invoked:
1. **Utility / protocol commands** (`acp`, `models`, `mcp`, `--help`, `--version`, or `AGY_FIXPACK_BYPASS=1`) → forwarded directly to the real `agy` binary.
2. **Interactive TUI already inside `herdr`** → detects the active `herdr` terminal environment, reuses it directly (**never** nests a second multiplexer), ensures the background daemon is running, and launches real `agy` in place.
3. **Interactive TUI in a plain terminal** → starts `herdr` (`hc`) + the background daemon, spawns real `agy` inside `hc`, and attaches straight back into your current terminal so the TUI feels 100% native.
4. **Headless print mode (`agy -p`)** → needs no `herdr`; halts cleanly via `PreInvocation` when your custom token cap is reached, builds the 4-layer handoff, and resumes automatically in a fresh generation (transparently mapping `--conversation` IDs across resets).

### 4. Closed-Loop Cache Keepalive & Strict Isolation
- **Adaptive Keepalive**: Above `120k` tokens, idle sessions receive lightweight warm pings at a model-aware cadence (`195s` for Gemini 4, `270s` for Claude). If a ping still misses the cache, the interval tightens to `120s` for that idle stretch; if a `120s` ping also misses, warming aborts automatically so no tokens are wasted.
- **Strict `agy`-Only Scope**: Every hook, daemon tick, and wrapper check applies strictly to `agy` — `claude`, `codex`, `opencode`, `pi`, and plain shell sessions are never touched.

---

## Quick Start

### Prerequisites
- [Bun](https://bun.sh/) (`>= 1.4`) and [Node.js](https://nodejs.org/) (`>= 20`)
- Google Antigravity CLI (`agy`)
- Optional for Tier 2 interactive hosting: [`herdr`](https://github.com/herdrdev/herdr) (`hc`)

### 1. Clone & Link
```bash
git clone https://github.com/beforetheflood/agy-fixpack.git
cd agy-fixpack
bun install
bun link   # exposes `agy-fixpack` globally (or run via `bun run <script>`)
```

> **Automatic Language Detection (`en` / `zh`):** All CLI commands automatically detect your OS/terminal language and switch between English and Simplified Chinese. Override anytime with `--lang en`, `--lang zh`, or `AGY_FIXPACK_LANG=en|zh`.

### 2. Tier 1 — Setup & Diagnostics
```bash
# Full-screen interactive TUI configurator (3 tabs, inline edit, presets, live EN/ZH toggle, save/uninstall)
agy-fixpack setup

# Non-interactive install (--preset unattended | tier1-only | minimal)
agy-fixpack setup --preset unattended --yes

# Audit toolchain, statusline, agy-shim PATH order, #1890 4x trap, cache TTL & persisted safety alerts
agy-fixpack doctor
```

### 3. Tier 2 — Using the `agy`-Compatible Runtime
```bash
# Invoke directly (all flags and subcommands are 100% compatible with native agy)
agy-fixpack agy
agy-fixpack agy -p "Fix failing tests and summarize changes"

# Or install the optional PATH shim so typing `agy` routes through Tier 2 automatically
agy-fixpack feature install agy-shim

# Customize context cap anywhere in 100k–450k (default 400k)
agy-fixpack feature config compaction --set contextCap=320000

# Run the headless background daemon manually (or let `agy-fixpack agy` manage it)
agy-fixpack daemon
agy-fixpack daemon --once --json
```

---

## Per-Feature Install, Configure & Uninstall (11 Independent Features)

Every single feature in both tiers can be inspected, installed, configured, or removed independently:

```bash
agy-fixpack feature list
agy-fixpack feature install <featureId>
agy-fixpack feature config <featureId> --set key=value [--set key2=value2]
agy-fixpack feature uninstall <featureId>
```

| Feature ID | Tier | Default (`unattended`) | Key Configuration Options (`--set`) |
| :--- | :---: | :---: | :--- |
| `statusline` | T1 | Enabled | `preset=compact\|balanced\|full`, `stackWithDefault`, `showTps`, `showDailyStats`, `showQuota`, `showTier2Status` |
| `output-filter` | T1 | Enabled | `enabled=true\|false`, `capBytes=7900` (`512–65536`) |
| `auto-approve` | T1 | Enabled | `mode=smart-pretooluse-gate\|herdr-skip-perms-blacklist\|unchanged`, optional L2 judge & L3 fallback: `llmJudge`, `judgeBaseUrl`, `judgeModel`, `judgeApiKeyEnv`, `judgeReasoningEffort`, `judgeFallback=ask\|deny`, `judgeTimeoutMs`, `judgeCacheTtlSec` |
| `rules` | T1 | Enabled | `target=global-rule\|project-rule\|fenced-agents-md`, `fastIo`, `unattendedDiscipline`, `narrateProgress` |
| `subagent-guard` | T1 | Disabled by design | `agy-fixpack` does not touch, warn, cap, or compact subagents — subagent context stays 100% native to `agy` |
| `stop-guard` | T1 | Optional | `enabled=true\|false` (bounded 3-retry + no-progress stall release) |
| `session-binding` | T1 | Enabled | `enabled=true\|false` (supports `HC_TERMINAL_ID` & `HERDR_PANE_ID`) |
| `agy-shim` | T2 | Optional | `enabled=true\|false` (cross-platform non-destructive PATH wrapper) |
| `compaction` | T2 | Enabled | `contextCap=400000` (`100000–450000`), `precomputeLead=60000`, `rawUserTailTokens=20000`, `summarizerMode=in-session-cached\|agy-cli\|openai-compatible`, `strategy=clear-splice\|native-compact` |
| `keepalive` | T2 | Enabled | `enabled=true\|false`, `intervalsSec=195`, `maxPingsPerIdle=5`, `minTokensRoi=120000` |
| `safety-monitor` | T2 | Enabled | `enabled=true\|false` (`429` bursts, silent token burn, redacted cloud safety logs) |

---

## Clean Uninstall

Removing `agy-fixpack` cleanly stops any running background daemon, disables Tier-2 flags, restores pre-install `hooks.json`, `settings.json` (preserving any custom `statusLine` you replaced after install), and `AGENTS.md` byte-for-byte, removes only `agy-fixpack-*` hooks and managed rule blocks, deletes the PATH shim, and never touches your own hooks or other harnesses:

```bash
agy-fixpack uninstall
```

---

## Cross-Platform Support

Verified across **Windows 11 (`x64`)**, **Ubuntu Linux (`24.04 x86_64`)**, and **macOS (`Darwin arm64`)**. Detailed benchmarks, research notes, and verification results live in:

- [`docs/verification.md`](docs/verification.md) — Cross-OS test matrix, `statusLine` & shim checks, live `agy` hook verification
- [`docs/research/README.md`](docs/research/README.md) — Research index
  - [`why-not-alternatives.md`](docs/research/why-not-alternatives.md) — Why ACP, Desktop 2.0, Python SDK, `.db` forks, `/btw`, and external MCP wrappers were rejected
  - [`compaction-benchmarks.md`](docs/research/compaction-benchmarks.md) — Native `/compact` anatomy vs. `agy-fixpack` 3-arm benchmarks
  - [`cache-ttl-study.md`](docs/research/cache-ttl-study.md) — Empirical cache-survival histogram & closed-loop keepalive design

---

## Acknowledgments

`agy-fixpack` is built with gratitude to the open-source projects whose ideas, engineering insights, and ecosystem tools made this suite possible:

- **[`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)** (MIT) — Inline tool-output size insight and fast `SessionStart` workspace binding.
- **[`zou172866/Antigravity-agy-dart`](https://github.com/zou172866/Antigravity-agy-dart)** (MIT) — Failure-line log distillation, safety monitoring, and Gemini 4 cache-recomputation ROI modeling.
- **[`oil-oil/agy-fast-io`](https://github.com/oil-oil/agy-fast-io)** (MIT) — Minimalist I/O and anti-bloat engineering rules.
- **[`onkarbadve/agy-auto`](https://github.com/onkarbadve/agy-auto)** (MIT) — Three-layer permission gate architecture.
- **[`jtaroreh/agystack`](https://github.com/jtaroreh/agystack)** (MIT) — Subagent context isolation patterns.
- **[`wjgoarxiv/litgravity`](https://github.com/wjgoarxiv/litgravity)** (MIT) — Agentic workflow guardrails and engineering discipline.
- **[`anomalyco/opencode`](https://github.com/anomalyco/opencode)** (MIT) — Progressive transcript degradation, 7-section compaction summary structure, and 60k background precompute lead.
- **[`openai/codex`](https://github.com/openai/codex)** (Apache-2.0) — Verbatim user-tail preservation across compaction windows.
- **[`herdrdev/herdr`](https://github.com/herdrdev/herdr)** (MIT) — Native terminal multiplexer powering Tier 2 interactive session hosting.
- **[`devswha/ovis`](https://github.com/devswha/ovis)** (MIT) — Compatible frontend ecosystem client for `herdr`.

See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for full license notices and explicit non-MIT/unlicensed exclusions.

---

## License

[MIT](LICENSE)
