<div align="center">

# AGY Fixpack

**A companion toolkit for Google's Antigravity CLI (`agy`): earlier, configurable compaction, quieter command output, a layered permission gate, a better status line, and prompt-cache keepalive — without patching `agy`.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >=20](https://img.shields.io/badge/Node-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Bun >=1.4](https://img.shields.io/badge/Bun-%3E%3D1.4-f472b6.svg)](https://bun.sh/)
[![Platform: Windows | macOS | Linux](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-64748b.svg)](#cross-platform-support)

**English** | [简体中文](README.zh-CN.md)

</div>

---

- **Uses official extension points only.** Everything is installed through `hooks.json`, `settings.json` (`statusLine`), rule files and an optional wrapper around `agy`. Your own hooks, `AGENTS.md` and `settings.json` entries are kept, and `agy-fixpack uninstall` restores the files it changed byte-for-byte.
- **`agy` keeps working the way it does today.** Same flags, slash commands, shortcuts and exit codes, in any terminal, IDE terminal or `herdr`. Other agents (`claude`, `codex`, `opencode`, `pi`) and plain shells are not affected.

The project has two tiers:

- **Tier 1** (no background process): status line with per-pool quotas, a 7.9 KB command-output filter, the L0–L3 permission gate with an optional LLM judge, rule files, a bounded stop guard, and `doctor` diagnostics.
- **Tier 2** (optional runtime): agy's own compaction at a cap you choose (`30k–450k`), with git state, edited files and recent errors added back after every compaction; prompt-cache keepalive with optional Idle-to-Compact; cloud safety-log monitoring.

<p align="center">
  <img src="docs/assets/setup-tui-en.gif" alt="agy-fixpack interactive setup configurator demo" width="820" />
</p>

---

## What it fixes

| In stock `agy` | With `agy-fixpack` |
| :--- | :--- |
| Auto-compaction starts around ~506k tokens; the setting for it (`AGY_CLI_AUTO_COMPACT_OVERRIDE`) is only mentioned in agy's changelog, and agy's summary leaves out the workspace state | agy compacts at your cap (`30k–450k`, default `400k`) in the same conversation, with the screen history kept. After every compaction (yours, `/compact` or agy's own) the next model call gets git status, the diff stat, edited files, recent failing commands and any recent message the summary does not quote. |
| Command output over ~10 KB spills to a file, costing extra tool calls | Noisy, safe commands run through a filter that keeps failure lines and the exit code within 7.9 KB, and adds no tool definitions to the prompt. |
| Permissions are either all-or-nothing (`--dangerously-skip-permissions`) or constant prompts | L0 denies a short list of dangerous actions, L1 auto-approves ordinary engineering work, and everything else goes to agy's own policy or, optionally, an LLM judge (L2) with your choice of `ask` / `deny` as the fallback (L3). |
| The prompt cache expires while you are away | Above `120k` tokens, idle sessions get light warm-up pings (`195s` Gemini 4 / `270s` Claude); a missed ping tightens to `120s`, a second miss stops warming. |
| Hidden quota costs and stuck completion loops | `doctor` flags custom-agent setups that bill at 4x, prompt-cache busters at turn 0 and recorded cloud safety alerts; the stop guard limits how often agy is sent back to work. |

---

## Architecture

```mermaid
flowchart TB
    subgraph T1["Tier 1 — agy hooks, statusLine and rules (no daemon)"]
        SL["Status line (settings.json statusLine)"]
        OF["7.9 KB output filter"]
        AA["L0-L3 permission gate"]
        RL["Rule files + 1-line progress notes"]
        SG["Stop guard (max 3 retries, stall release)"]
        DOC["doctor diagnostics"]
    end

    subgraph T2["Tier 2 — optional runtime"]
        SHIM["agy-fixpack agy / optional agy-shim on PATH"]
        INHERDR["Inside a herdr pane: run agy in that pane"]
        PLAIN["Plain terminal: host agy in herdr and attach"]
        PRINT["Headless -p: agy with the cap, no herdr"]
        DAEMON["Daemon: keepalive, Idle-to-Compact, safety monitor"]
    end

    T1 --> AGY["Google Antigravity CLI (agy)"]
    SHIM --> INHERDR & PLAIN & PRINT
    INHERDR & PLAIN --> DAEMON
```

- **Tier 1** is plain configuration for `agy`: hooks, a `statusLine` command and rule files. Nothing runs in the background.
- **Tier 2** adds `agy-fixpack agy` (optionally installed as `agy` on your `PATH` via `agy-shim`) and `agy-fixpack daemon`. How `agy` is started depends on where you run it:
  - **Inside a `herdr` pane:** the wrapper runs `agy` in that pane and makes sure the daemon is running.
  - **In a plain terminal:** it starts `herdr` (`hc`) and the daemon, runs `agy` in a new pane and attaches your terminal to it. Leaving the terminal in any way (quitting agy, closing the window, detaching) ends that pane, so nothing keeps running unattended; resume with `agy -c`. Without `hc` installed it runs `agy` directly.
  - **Headless (`agy -p "..."`):** no `herdr` involved; see [headless runs](#headless--p-runs).
  - **Utility subcommands** (`acp`, `models`, `mcp`, `help`, `--version`, …), non-interactive runs without `-p`, and `AGY_FIXPACK_BYPASS=1` go straight to the real `agy`.

### `agy` CLI vs. Antigravity Desktop

`agy` and Antigravity Desktop share `~/.gemini/config/` (`hooks.json` and `rules/`), so most Tier 1 features apply to both:

| Feature | `agy` CLI | Antigravity Desktop / IDE | Notes |
| :--- | :---: | :---: | :--- |
| Output filter (`PreToolUse` overwrite + `PostToolUse`) | Yes | Expected (shared `hooks.json`; not re-tested) | |
| Permission gate + optional L2 judge (`PreToolUse`) | Yes | Expected (shared `hooks.json`; not re-tested) | `auto-approve` can be turned off on its own |
| Rule files and stop guard (`Stop`) | Yes | Yes | Shared rules and hook registry |
| Status line (`settings.json statusLine`) | Yes | No | CLI only |
| Tier 2 (compaction cap, keepalive, `agy-shim`) | Yes | No | Needs `herdr` or the CLI wrapper |

---

## Status line

`agy-fixpack` sets agy's `statusLine` command to a small formatter that adapts to terminal width (`>=110`, `80–109`, `<80` columns), respects `NO_COLOR`, and measures context against your compaction cap (or against agy's own context window when the custom cap is off):

**Wide (`>= 110` columns, 2 lines):**
```text
Gemini 4 Neon (High) · ████░░░░░░ 184k/400k (46%)
Cache 88% (day 91%) · Today 1.2M tok · Gem-5h 71% (2h19m) · Gem-wk 32% (4d) · 3P-5h 100% · Tier2: KA 195s
```

**Medium (`80–109` columns, 2 shorter lines):**
```text
G4 Neon·H · ████░░░░ 184k/400k (46%)
Cache 88% · Today 1.2M tok · Gem-5h 71% · Gem-wk 32% · KA 195s
```

**Narrow (`< 80` columns or `preset=compact`, 1 line):**
```text
G4 Neon·H · ███░░░ 184k/400k (46%) · 88% cache · Gem-5h 71%
```

`Cache` is the session's cache hit rate and `day` today's, both over every model request: cached prompt tokens divided by all prompt tokens, from the usage agy reports once each request is done (`context_window.current_usage`). On Gemini 4 roughly the last 2k tokens of every request are never cached, so a small session reads lower than a large one with the same caching. There is no tokens-per-second figure: agy reports usage only after a request has finished, gives no request timing, and its output tokens include hidden thinking.

Options: `preset=compact|balanced|full`, `stackWithDefault`, `showDailyStats`, `showQuota`, `showTier2Status`. The Tier-2 badge comes from the daemon itself: `Tier2: offline` when there is no recent daemon heartbeat, `syncing…` in a herdr pane the daemon has not picked up yet (it takes every agy pane in herdr over on its next tick), `not managing this pane` when the daemon runs but agy is not in a herdr pane, otherwise the keepalive state (`KA 195s` / `KA 120s` / `KA off(cold)`, or why it is not pinging: `KA <min`, `KA max`, `KA n/a(model)` — keepalive only targets Gemini 4 and Claude —, `KA done(compacted)` after a compaction until the next model reply, or `KA paused(busy)` when agy has shown its model-turn spinner for over two minutes).

---

## How it works

The reasoning behind each part is in [`docs/design-ideas.md`](docs/design-ideas.md) ([简体中文](docs/design-ideas.zh-CN.md)).

### Tier 1

- **Output filter (`<= 7.9 KB`).** A `PreToolUse` hook rewrites noisy commands that the permission gate already rates L1-safe into one plain statement, `node '<cli-filter.mjs>' --cap-bytes N --cmd '<command>'`. The filter strips ANSI and progress-bar noise, keeps failure lines and the exit code, and returns the result inline before agy would spill it to a file. The command stays readable because agy's own cloud safety monitor flags encoded payloads as obfuscation. agy runs hook-rewritten commands outside its terminal sandbox, so setup adds one managed `permissions.allow` rule matching the filter statement (removed on uninstall). Grey-zone commands, pipelines, redirects and interactive commands are never rewritten. By default only search and status commands that run no repository code are filtered (`rg`, `grep`, `fd`, `tree`, `git log/blame/grep/shortlog`, `docker ps/images/inspect`, `kubectl get/describe`). `git status` is left alone: its output is short, and agy's cloud safety monitor flags a command run through the filter script. Build, test, install and lint commands (`npm test`, `cargo build`, `pytest`, `make`, `eslint`, ...) are filtered only after you set `wrapBuildCommands=true` (setup TUI: Output Filter). They then run outside agy's terminal sandbox with your full user permissions, including code from the repository (npm scripts, postinstall, `build.rs`, `conftest.py`, Makefiles), so only turn it on for repositories you trust. On Windows a non-zero exit code is also printed as `[agy-fixpack: exit code N]`, because PowerShell reduces native exit codes to 0/1.
- **Permission gate (L0–L3).** Built on how agy actually treats `PreToolUse` answers (checked with a live probe): `allow` is neutral and leaves the decision to agy's own Agent Mode / tool-permission policy, `auto_approve` approves, and several hooks merge most-restrictive-wins. Shell commands are parsed per dialect (bash/zsh on Linux and macOS; PowerShell 5.1 / 7 and `cmd /c` on Windows), so rules look at what actually runs, not at text inside quotes or search patterns.
  - **L0 (`deny`)** — a short list of red lines: deleting root, home or system directories, disk formatting and power control, privilege escalation (`sudo`, `runas`, `Start-Process -Verb RunAs`; the message gives you the exact command to run yourself), download-and-execute (`curl | sh`, `iwr | iex`, `Invoke-Expression`), `-EncodedCommand`, `git push --force` / `+refspec` / `--mirror`, reads of host credential stores (`~/.ssh`, `~/.aws`, `~/.gnupg`, cloud and agent OAuth tokens, including via symlinks and globs), cloud-metadata SSRF and `LD_PRELOAD`.
  - **L1 (`auto_approve`)** — ordinary engineering work: reading, searching and editing in the workspace, tests/builds/linters through common toolchains, installing declared dependencies, local reversible git operations, deleting regenerable build output, writing to the agent's own artifact directory, and non-sensitive reads outside the workspace. `invoke_subagent` is auto-approved as well.
  - **Grey zone** — everything else, e.g. reading `.env`, editing hooks/CI/`AGENTS.md`, `git reset --hard`, running workspace scripts, installing new packages, network requests with bodies. With L2 off it is left to agy's own policy (`allow`). With L2 on, a two-stage classifier that sees neither the model's reasoning nor tool output (`src/hooks/agy-judge-prompt.mjs`) approves, denies, or hands over to your **L3** choice (`ask` or `deny`).
  - Add your own token-exact command prefixes with `allowCommandPrefixes` / `excludeCommandPrefixes`; these are read only from your user-global `config.json`, not from repositories. Every decision is logged with its layer to `<state>/debug/events.jsonl`. `toolPermission: "strict"` and admin-enforced review policies in agy take precedence over hook approvals (`doctor` warns about this).
- **Status line.** Reads agy's live token and per-pool quota data (`Gem-5h`, `Gem-wk`, `3P-5h`, `3P-wk`, active model's pool first) about every 300 ms, counts per-session deltas so refreshes are not double-counted, and folds to fit the terminal.
- **Rules and stop guard.** Rule files ask for short one-line progress notes (without expanding collapsed tool logs). The optional stop guard runs a verification command when agy tries to stop with uncommitted changes (`verifyCmd=auto` detects `package.json` `test`, cargo, go, pytest or `make test`; pytest runs with the project's `.venv` Python, or `uv run` in a uv project), skips it when only documentation or images changed, does not block when the command outlives `timeoutSec` (default 110 s; a slow suite is not a failing one), sends agy back at most 3 times per user turn, releases early when a retry makes no progress, and logs each decision to `<state>/debug/events.jsonl`.

### Compaction

agy compacts by itself and records a `CHECKPOINT` step in the same conversation: the conversation ID stays, the screen keeps its history, and the summary is written from the warm prompt cache. agy-fixpack only changes when that happens and adds what agy's summary leaves out:

- **Your cap.** agy reads its threshold from `AGY_CLI_AUTO_COMPACT_OVERRIDE` (a token count, `800K`, or `80%`; documented in `agy changelog`, 1.5.15). The wrapper sets it to `contextCap` (`30k–450k`, default `400k`) on the agy process it starts, interactive and `-p` alike. Your shell, the system environment and the herdr server are not changed. A plain `agy` that does not go through the wrapper or `agy-shim` compacts at agy's default (`doctor` points this out).
- **Workspace state after each compaction.** agy's summary lists your requests, the work state, subagents and background tasks, but not the workspace. A `PreInvocation` hook notices a new `CHECKPOINT` and, before the next model call, injects one system message with `git status`, `git diff --stat`, the files edited before the compaction, recent failing commands and any recent message of yours the summary does not quote, marked as verified facts the model should not re-check. This also works for `/compact` and for agy's own compaction, without the daemon.
- **Turned off** (`feature config compaction --set enabled=false`): agy compacts at its own default; the status line measures against agy's context window.

### Headless `-p` runs

`agy -p` runs need no `herdr`. The wrapper starts the real agy once with your cap, and agy compacts within the run as often as needed (checked with a real run: two compactions inside one turn, same conversation ID, correct answer). In `-p` mode agy cannot ask you anything, so calls that would need confirmation are refused unless L1 or the L2 judge approves them.

### Keepalive

### Keepalive

- Above `120k` tokens, idle sessions get light warm-up pings at a model-aware interval (`195s` Gemini 4, `270s` Claude), anchored to the last real model request. A ping that misses the cache tightens the interval to `120s` for that idle stretch; a miss at `120s` stops warming until your next turn. At most `maxPingsPerIdle` (default 5) pings per idle stretch.
- **Idle-to-Compact** (optional, off by default; `compactOnMaxPings`): after keepalive has used its last ping and you are still away one more interval, the daemon types agy's native `/compact` once (never over an unsent draft) and waits for its `CHECKPOINT`, so your return does not re-read the whole context. If keepalive gives up earlier because the cache went cold (`KA off(cold)`), it compacts right away instead: there is no warm cache left to wait on. After a compaction, keepalive and Idle-to-Compact stay idle until the model replies again: nothing new is there to compact, and the new prefix is not cached yet.
- Pings are ordinary turns: agy shows `[AGY_FIXPACK_KEEPALIVE:…] Reply exactly: OK` and the `OK` reply on screen and stores them in the transcript, because agy has no hidden input. agy's compaction summary may mention them; the post-compaction message never quotes them.
- Pings are timed from the last model request, not from herdr's status. agy moves any command that runs longer than about 10 s to a background task, and while one (or a subagent) runs herdr keeps reporting the pane as `working` although the model has ended its turn and only waits. Keepalive pings such a pane once the interval since the last request has passed (measured: the ping is answered at once and the background task keeps running). It never types while agy shows its model-turn spinner (`Working...`): a message typed then waits for the running step and joins the task. If that state lasts over two minutes the status line shows `KA paused(busy)`.
- Keepalive, hooks and the daemon only act on `agy` sessions.

---

## Quick start

### Prerequisites
- [Bun](https://bun.sh/) (`>= 1.4`) and [Node.js](https://nodejs.org/) (`>= 20`)
- Google Antigravity CLI (`agy`)
- Optional, for Tier 2 in interactive sessions: [`herdr`](https://github.com/herdrdev/herdr) (`hc`)

### 1. Clone and link
```bash
git clone https://github.com/beforetheflood/agy-fixpack.git
cd agy-fixpack
bun install
bun link   # puts `agy-fixpack` on your PATH (or use `bun run <script>`)
```

All commands follow your system language (English or Simplified Chinese). Override with `--lang en|zh` or `AGY_FIXPACK_LANG=en|zh`.

### 2. Tier 1: set up and check
```bash
# Full-screen configurator (tabs, inline editing, presets, EN/ZH toggle, save/uninstall)
agy-fixpack setup

# Non-interactive install (--preset unattended | tier1-only | minimal)
agy-fixpack setup --preset unattended --yes

# Check toolchain, status line, agy-shim PATH order, 4x custom-agent billing, cache TTL, safety alerts,
# missing managed hooks, a stopped daemon, an unreachable L2 judge and toolPermission=strict
agy-fixpack doctor
```

### 3. Tier 2: run agy through the wrapper
```bash
# Same flags and subcommands as agy
agy-fixpack agy
agy-fixpack agy -p "Fix failing tests and summarize changes"

# Optional: make plain `agy` go through the wrapper
agy-fixpack feature install agy-shim

# Set the compaction cap (30k–450k, default 400k)
agy-fixpack feature config compaction --set contextCap=320000

# Turn on Idle-to-Compact
agy-fixpack feature config keepalive --set compactOnMaxPings=true

# Run the daemon yourself (`agy-fixpack agy` normally starts it)
agy-fixpack daemon
agy-fixpack daemon --once --json

# Check, stop or restart the background daemon
agy-fixpack daemon status
agy-fixpack daemon restart
```

A running daemon keeps the code it started with. `setup`, saving in the setup TUI and `feature install/uninstall` restart a running daemon for you, so after `git pull` re-running setup is enough; otherwise run `agy-fixpack daemon restart`. Config changes need no restart: the daemon re-reads `config.json` on every tick.

Restarting herdr (`hc server restart`) disconnects every attached pane. agy keeps running in panes you opened inside herdr; reconnect with `hc attach <pane>`. A pane the wrapper opened from a plain terminal ends when its terminal loses the connection. Restart it from a normal terminal, not from inside an agy pane or an agent's command: the herdr server hands its own environment (for example `TERM=dumb` from agy's tool shell) to every pane it starts later.

---

## Features

Each feature can be listed, installed, configured and removed on its own:

```bash
agy-fixpack feature list
agy-fixpack feature install <featureId>
agy-fixpack feature config <featureId> --set key=value [--set key2=value2]
agy-fixpack feature uninstall <featureId>
```

| Feature ID | Tier | Default (`unattended`) | Main options (`--set`) |
| :--- | :---: | :---: | :--- |
| `statusline` | T1 | On | `preset=compact\|balanced\|full`, `stackWithDefault`, `showDailyStats`, `showQuota`, `showTier2Status` |
| `output-filter` | T1 | On | `enabled=true\|false`, `capBytes=7900` (`512–65536`), `wrapBuildCommands=false` (opt-in; build/test commands then run outside agy's sandbox) |
| `auto-approve` | T1 | On | `mode=smart-pretooluse-gate\|herdr-skip-perms-blacklist\|unchanged`; optional L2 judge and L3 fallback: `llmJudge`, `judgeBaseUrl`, `judgeModel`, `judgeApiKeyEnv`, `judgeReasoningEffort`, `judgeFallback=ask\|deny`, `judgeTimeoutMs`, `judgeCacheTtlSec`, `judgeStage2ReasoningEffort`; prefix rules `allowCommandPrefixes` / `excludeCommandPrefixes` (`;`-separated) |
| `rules` | T1 | On | `target=global-rule\|project-rule\|fenced-agents-md`, `fastIo`, `unattendedDiscipline`, `narrateProgress` |
| `stop-guard` | T1 | Off | `enabled=true\|false`, `verifyCmd=auto\|<command>\|""`, `timeoutSec=110` (10–600) |
| `session-binding` | T1 | On | `enabled=true\|false` (reads `HC_TERMINAL_ID` and `HERDR_PANE_ID`; runs on `SessionStart` and before each model call, so resumed sessions are bound too; subagents are ignored) |
| `agy-shim` | T2 | Off | `enabled=true\|false` (wrapper named `agy` placed first on your PATH) |
| `compaction` | T2 | On | `enabled=true\|false`, `contextCap=400000` (`30000–450000`; handed to agy as `AGY_CLI_AUTO_COMPACT_OVERRIDE`). Also installs the post-compaction hook. |
| `keepalive` | T2 | On | `enabled=true\|false`, `intervalsSec=195`, `maxPingsPerIdle=5`, `minTokensRoi=120000`, `compactOnMaxPings=false` (Idle-to-Compact) |
| `safety-monitor` | T2 | On | `enabled=true\|false` (`429` bursts, silent token burn, redacted cloud safety logs) |

---

## Uninstall

```bash
agy-fixpack uninstall
```

Uninstall stops the daemon, turns off Tier 2, restores `hooks.json`, `settings.json` and `AGENTS.md` byte-for-byte to their pre-install state (if you replaced the `statusLine` with your own after installing, yours is kept), removes only `agy-fixpack-*` hooks and managed rule blocks, removes the PATH shim, and deletes config files that setup created if they are empty again. Your own hooks and other tools' configuration are left alone.

---

## Cross-platform support

Targets **Windows 11 (`x64`)**, **Ubuntu Linux (`24.04 x86_64`)** and **macOS (`Darwin arm64`)**. Linux and Windows have been tested end to end against the real `agy` CLI; macOS has not been tested on a real machine yet and is covered by unit tests only. Details in [`docs/verification.md`](docs/verification.md).

Windows specifics:
- `agy-shim` installs `agy.ps1` and `agy.cmd`, and edits your user `PATH` in `HKCU\Environment` without expanding `%VAR%` entries. Use PowerShell for multi-line `-p` prompts; `cmd.exe` cannot pass them through `%*`.
- Hook and status-line commands are written without quotes, because agy runs them through `cmd.exe /c` and quoted paths break there: paths with spaces use their 8.3 short form, or a small launcher script in the state directory when 8.3 names are disabled.
- Background processes start without a console window, and the daemon is started outside the Windows job object `herdr` puts each pane in, so closing a pane does not stop it.

### Further reading
- [`docs/design-ideas.md`](docs/design-ideas.md) ([简体中文](docs/design-ideas.zh-CN.md)) — why each part works the way it does
- [`docs/verification.md`](docs/verification.md) — what has been tested for real and what only by unit tests
- [`docs/research/README.md`](docs/research/README.md) — research notes
  - [`why-not-alternatives.md`](docs/research/why-not-alternatives.md) — why not ACP, Desktop 2.0, the Python SDK, `.db` edits, `/btw` or MCP output wrappers
  - [`compaction-benchmarks.md`](docs/research/compaction-benchmarks.md) — native `/compact` vs. the earlier `agy-fixpack` handoff (historical)
  - [`cache-ttl-study.md`](docs/research/cache-ttl-study.md) — measured cache survival and the keepalive design

---

## Acknowledgments

Ideas from these projects shaped `agy-fixpack` (no code is copied from them):

- **[`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)** (MIT) — keeping tool output under agy's inline size limit; fast `SessionStart` workspace binding.
- **[`zou172866/Antigravity-agy-dart`](https://github.com/zou172866/Antigravity-agy-dart)** (MIT) — failure-line extraction from logs, safety monitoring, Gemini 4 cache-recomputation cost model.
- **[`oil-oil/agy-fast-io`](https://github.com/oil-oil/agy-fast-io)** (MIT) — concise I/O rules for the agent.
- **[`onkarbadve/agy-auto`](https://github.com/onkarbadve/agy-auto)** (MIT) — layered `PreToolUse` approval gate.
- **[`wjgoarxiv/litgravity`](https://github.com/wjgoarxiv/litgravity)** (MIT) — workflow guardrails.
- **[`anomalyco/opencode`](https://github.com/anomalyco/opencode)** (MIT) — progressive transcript degradation and the 7-section summary structure.
- **[`openai/codex`](https://github.com/openai/codex)** (Apache-2.0) — keeping recent user messages verbatim across compaction.
- **[`herdrdev/herdr`](https://github.com/herdrdev/herdr)** (MIT) — the terminal multiplexer Tier 2 uses for interactive sessions.

License details and excluded projects: [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

---

## License

[MIT](LICENSE)
