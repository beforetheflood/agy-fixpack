# Cross-Platform & Harness Verification Report

This report summarizes the verified test suites, cross-OS checks, live `agy` hook checks, responsive `statusLine` HUD checks, and Tier 2 headless/interactive runtime verification for `agy-fixpack`. All tests ran in isolated temporary directories without modifying user configuration files (`~/.gemini/config/` or `~/.gemini/antigravity-cli/settings.json`).

---

## 1. Cross-Platform Verification Matrix (Windows 11 / Ubuntu 24.04 / macOS arm64)

| Verification Area | Windows 11 (`x64`) | Linux (`Ubuntu 24.04 x86_64`) | macOS (`Darwin arm64`) |
| :--- | :--- | :--- | :--- |
| **Toolchain** | `bun 1.4.5`, `node v26.13.0`, `rg 16.0.0`, `hc 0.1.22`, `agy 1.5.19` | `bun 1.4.5`, `node v24.22.3`, `rg 14.1.0`, `hc 0.1.17`, `agy 1.5.14` | `bun 1.4.5`, `node v26.4.0`, `rg 16.0.0`, `hc 0.1.17`, `agy 1.5.19` |
| **Standalone Test Suite (`bun test`, 8 files)** | **48 pass / 0 fail** (572 assertions, `18.57s`) | **48 pass / 0 fail** (571 assertions, `1.30s`) | **48 pass / 0 fail** (571 assertions, `2.27s`) |
| **Typecheck (`tsc --noEmit`)** | Exit `0` | Exit `0` | Exit `0` |
| **Bilingual CLI (`--lang en` & `zh`)** | `--help` & `feature list` (11 features, Tier 1/2) verified | `--help` & `feature list` (11 features, Tier 1/2) verified | `--help` & `feature list` (11 features, Tier 1/2) verified |
| **Isolated Full & Per-Feature Lifecycle** (`setup --preset unattended` → `contextCap=300000` OK / `500000` rejected → `statusline preset=compact` → `rules narrateProgress=false` → `install agy-shim` → `doctor --json` → `uninstall --yes`) | Exit `0`; `agy.cmd --version` returned `1.5.19`; `doctor` `6/6` tools, `0` taint; user `hooks.json`, `AGENTS.md`, `verbosity: "medium"` & prior `statusLine` restored; shim & `agy-fixpack-*` removed | Exit `0`; `+x` `agy --version` returned `1.5.14`; `doctor` `6/6` tools, `0` taint; user `hooks.json`, `AGENTS.md`, `verbosity: "medium"` & prior `statusLine` restored; shim & `agy-fixpack-*` removed | Exit `0`; `+x` `agy --version` returned `1.5.19`; `doctor` `6/6` tools, `0` taint; user `hooks.json`, `AGENTS.md`, `verbosity: "medium"` & prior `statusLine` restored; shim & `agy-fixpack-*` removed |
| **Command Output Filter (`<= 7.9 KB`)** | PowerShell UTF-8: exit code `42` preserved, 500-line/CJK output trimmed to `7,874 B` | POSIX `/bin/sh`: exit code `42` preserved, CJK/ANSI output trimmed to `7,872 B` | BSD `/bin/sh`: exit code `42` preserved, CJK/ANSI output trimmed to `7,872 B` |
| **Permission Gate & Symlink Escape Defense** | NTFS junction new-file escape → `ask`; self-protection → `deny`; `npm run deploy` → `ask`; internal summarizer → `allow` | Linux symlink new-file escape → `ask`; self-protection → `deny`; `npm run deploy` → `ask`; internal summarizer → `allow` | APFS symlink new-file escape → `ask`; self-protection → `deny`; `npm run deploy` → `ask`; internal summarizer → `allow` |
| **Tier 2 Headless Daemon (`daemon --once --json`)** | Live isolated `hc` (`agy` + shell pane): exit `0`, `ok=true, total=2, agy=1, skippedNonAgy=1` | Live isolated `hc` (`agy` + shell pane): exit `0`, `ok=true, total=2, agy=1, skippedNonAgy=1` | Live isolated `hc` (`agy` + shell pane): exit `0`, `ok=true, total=2, agy=1, skippedNonAgy=1` |
| **User Config Isolation** | Real `~/.gemini/config/` & `settings.json` untouched (`0` mutations) | Real `~/.gemini/config/` & `settings.json` untouched (`0` mutations) | Real `~/.gemini/config/` & `settings.json` untouched (`0` mutations) |

---

## 2. Live `agy` Hook, StatusLine, Shim & Security Verification

- **Frontend-agnostic 2-Tier boundary**: Confirmed the standalone repository contains zero external frontend coupling and zero personal environment leaks.
- **Live responsive `statusLine` subprocess**: Piped official `statusLine` JSON (`model`, `context_window`, `quota` 5h + weekly, `agent_state`) across `terminal_width=120` (2 full lines), `90` (2 compact lines), and `68` (1 crisp line) — exited `0` on all three breakpoints. Repeated identical payloads confirmed monotonic `statusline-daily.json` updates without double-counting (`totalInput=184000, totalOutput=4200, totalCacheRead=161920`).
- **Live `agy-fixpack agy` passthrough & anti-recursion**: Confirmed `agy-fixpack agy --help` forwards verbatim to real `agy` without intercepting flags (`exit=0`), `in-herdr-interactive` routing reuses an active `herdr` terminal (`HC_TERMINAL_ID`) without double-wrapping, and prepending `shimDir` to `PATH` executes `agy --version` cleanly (`1.5.19` Windows/macOS, `1.5.14` Linux) with zero recursion.
- **Transparent command output rewriting**: Confirmed live in an isolated temporary workspace that the pre-tool output filter rewrites noisy commands cleanly while executing the target command and preserving exact exit codes (`0` and non-zero `42`).
- **Hook precedence & chaining**: Verified `deny > force_ask > ask > allow`, downstream hooks inspecting the rewritten command, and explicit `{"decision":"allow"}` emission when running internal compaction summarization.
- **Headless `-p` `PreInvocation` cap-stop relay**: Verified empirically that `PreInvocation` `terminationBehavior: "terminate"` cleanly halts an in-flight headless `-p` turn when the configured `100k–450k` cap is reached, enabling `agy-fixpack agy` to run 4-layer compaction (`L0–L3`), maintain `--conversation` continuity across generations, and relaunch cleanly without `herdr`.
- **Self-protection & SSRF defense**: Verified hard-denial of writes to `.gemini/config/hooks.json`, `.agents/hooks.json`, hook script directories, and `.git/{config,hooks}`, blocking of `LD_PRELOAD`/`NODE_OPTIONS`/`GIT_SSH_COMMAND` environment injection, PowerShell `-EncodedCommand`/`-ExecutionPolicy Bypass`, `git push -f` (including global flags like `git -C . push -f`), and cloud metadata SSRF endpoints (`169.254.169.254`, `metadata.google.internal`, `[fd00:ec2::254]`).
- **Bounded stop & subagent guards**: Verified immediate JSON-EOF stdin handling, 3-retry cap + git diff SHA-256 no-progress stall release in `stop-guard`, and `340k` warning / configurable cap termination in `subagent-guard`.
- **Incremental cloud safety log scanner**: Verified byte-offset tracking, duplicate log deduplication, interleaved log splitting, secret redaction (`Bearer`, `api_key`), `sir_flash_lite` 5-hour cliff alerting (`4,400/5h`), and `severe_internal_risks_agy` burst alerts.
