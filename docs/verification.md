# Cross-Platform & Harness Verification Report

> **Historical (pre-2026-12).** Real-world use in 2026-11 showed that most results below came from mocked hooks and synthetic payloads and did not hold against the real `agy` CLI. The 2026-12 rework is being re-verified end-to-end against real `agy`; treat this page as background only until it is replaced.

This report summarizes the verified test suites, cross-OS checks, live `agy` hook checks, responsive `statusLine` HUD checks, and Tier 2 headless/interactive runtime verification for `agy-fixpack`. All tests ran in isolated temporary directories without modifying user configuration files (`~/.gemini/config/` or `~/.gemini/antigravity-cli/settings.json`).

---

## 1. Cross-Platform Verification Matrix (Windows 11 / Ubuntu 24.04 / macOS arm64)

| Verification Area | Windows 11 (`x64`) | Linux (`Ubuntu 24.04 x86_64`) | macOS (`Darwin arm64`) |
| :--- | :--- | :--- | :--- |
| **Toolchain** | `bun 1.4.5`, `node v26.13.0`, `rg 16.0.0`, `hc 0.1.22`, `agy 1.5.20` | `bun 1.4.5`, `node v24.22.3`, `rg 14.1.0`, `hc 0.1.17`, `agy 1.5.14` | `bun 1.4.5`, `node v26.4.0`, `rg 16.0.0`, `hc 0.1.17`, `agy 1.5.19` |
| **Standalone Test Suite (`bun test`, 10 files)** | **70+ pass / 0 fail** (850+ assertions, `tsc --noEmit` exit `0`, 3-OS GitHub Actions CI green) | **3-OS GitHub Actions CI green** (`ubuntu-latest`) | **3-OS GitHub Actions CI green** (`macos-latest`) |
| **Typecheck (`tsc --noEmit`)** | Exit `0` | Exit `0` | Exit `0` |
| **Bilingual CLI (`--lang en` & `zh`)** | `--help` & `feature list` (10 features, Tier 1/2) verified | `--help` & `feature list` (10 features, Tier 1/2) verified | `--help` & `feature list` (10 features, Tier 1/2) verified |
| **Isolated Full & Per-Feature Lifecycle** (`setup --preset unattended` → `contextCap=300000` OK / `500000` rejected → `statusline preset=compact` → `rules narrateProgress=false` → `install agy-shim` → `doctor --json` → `uninstall --yes`) | Exit `0`; `agy.cmd --version` returned `1.5.19`; `doctor` `6/6` tools, `0` taint; user `hooks.json`, `AGENTS.md`, `verbosity: "medium"` & prior `statusLine` restored; shim & `agy-fixpack-*` removed | Exit `0`; `+x` `agy --version` returned `1.5.14`; `doctor` `6/6` tools, `0` taint; user `hooks.json`, `AGENTS.md`, `verbosity: "medium"` & prior `statusLine` restored; shim & `agy-fixpack-*` removed | Exit `0`; `+x` `agy --version` returned `1.5.19`; `doctor` `6/6` tools, `0` taint; user `hooks.json`, `AGENTS.md`, `verbosity: "medium"` & prior `statusLine` restored; shim & `agy-fixpack-*` removed |
| **Command Output Filter (`<= 7.9 KB`)** | PowerShell UTF-8: exit code `42` preserved, 500-line/CJK output trimmed to `7,874 B` | POSIX `/bin/sh`: exit code `42` preserved, CJK/ANSI output trimmed to `7,872 B` | BSD `/bin/sh`: exit code `42` preserved, CJK/ANSI output trimmed to `7,872 B` |
| **Permission Gate & Symlink Escape Defense** | NTFS junction new-file escape → `ask`; self-protection → `deny`; `npm run deploy` → `ask`; internal summarizer → `allow` | Linux symlink new-file escape → `ask`; self-protection → `deny`; `npm run deploy` → `ask`; internal summarizer → `allow` | APFS symlink new-file escape → `ask`; self-protection → `deny`; `npm run deploy` → `ask`; internal summarizer → `allow` |
| **Tier 2 Headless Daemon (`daemon --once --json`)** | Live isolated `hc` (`agy` + shell pane): exit `0`, `ok=true, total=2, agy=1, skippedNonAgy=1` | Live isolated `hc` (`agy` + shell pane): exit `0`, `ok=true, total=2, agy=1, skippedNonAgy=1` | Live isolated `hc` (`agy` + shell pane): exit `0`, `ok=true, total=2, agy=1, skippedNonAgy=1` |
| **User Config Isolation** | Real `~/.gemini/config/` & `settings.json` untouched (`0` mutations) | Real `~/.gemini/config/` & `settings.json` untouched (`0` mutations) | Real `~/.gemini/config/` & `settings.json` untouched (`0` mutations) |

---

## 2. Live `agy` Hook, StatusLine, Shim & Security Verification

- **Frontend-agnostic 2-Tier boundary**: Confirmed the standalone repository contains zero external frontend coupling and zero personal environment leaks.
- **Live responsive `statusLine` (`agy 1.5.20` + `cmd.exe /c`)**: Captured real `agy 1.5.20` `statusLine` JSON in an isolated `hc` session and verified per-pool quota display (`Gem-5h`, `Gem-wk`, `3P-5h`, `3P-wk`, active model pool prioritized), Windows `cmd.exe /c` + `powershell.exe` execution (including spaces in home path), 3 terminal width breakpoints, and monotonic `statusline-daily.json` updates without double-counting.
- **Live `agy-fixpack agy` & `agy-shim` (`agy.cmd`) passthrough**: Verified `agy.cmd --version` (`1.5.20`), `--help`, and live headless `agy.cmd -p` execution against the real `agy` binary with zero recursion; verified clean Gen #2 `conversation-map.json` persistence and interactive `/clear` takeover confirmation before handoff injection.
- **L0–L3 whitelist-escalation gate & live L2 LLM judge**: Verified L0 hard-denial of credentials, SSRF, destructive commands, and active global `~/.gemini/config/hooks.json` / `.git/{config,hooks}` (while repo `src/hooks/` escalates to L2/L3); verified `realpathSync` trust-boundary defense against spoofed workspace `./cli-filter.mjs`; verified L2 reasoning-blind & output-blind LLM judge with `<recent_tool_history>` and intent-scoped caching, plus L3 `ask` vs `deny` fallback.
- **Live background daemon & byte-exact uninstall**: Verified config/runtime separation (`config.json` vs `state.json` — daemon `save()` never overwrites CLI config edits), persisted safety alerts (`state.json` + `alerts.jsonl` + `daemon.log` + `doctor` section `[6]`), live daemon PID termination on `uninstall`, preservation of post-install custom user `statusLine`, and byte-for-byte SHA-256 restore of pre-existing `hooks.json`, `settings.json`, and `AGENTS.md`.
- **Bounded stop guard**: Verified immediate JSON-EOF stdin handling and 3-retry cap + git diff SHA-256 no-progress stall release in `stop-guard`.
- **Incremental cloud safety log scanner**: Verified byte-offset tracking, duplicate log deduplication, interleaved log splitting, secret redaction (`Bearer`, `api_key`), `sir_flash_lite` 5-hour cliff alerting (`4,400/5h`), and `severe_internal_risks_agy` burst alerts.
