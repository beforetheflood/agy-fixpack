# Cross-Platform & Browser Verification Report

This report summarizes the verified test suites, cross-OS checks, live `agy` hook checks, headless daemon checks, standalone Tier 3 Ovis patcher checks, and browser end-to-end checks for `agy-fixpack`. All tests ran in isolated temporary directories without touching user configuration files (`~/.gemini/config/`).

---

## 1. Cross-Platform Verification Matrix (Windows 11 / Ubuntu 24.04 / macOS arm64)

| Verification Area | Windows 11 (`x64`) | Linux (`Ubuntu 24.04 x86_64`) | macOS (`Darwin arm64`) |
| :--- | :--- | :--- | :--- |
| **Toolchain** | `bun 1.4.5`, `node v26.13.0`, `rg 16.0.0`, `hc 0.1.22`, `agy 1.5.19` | `bun 1.4.5`, `node v24.22.3`, `rg 14.1.0`, `hc 0.1.17`, `agy 1.5.14` | `bun 1.4.5`, `node v26.4.0`, `rg 16.0.0`, `hc 0.1.17`, `agy 1.5.19` |
| **Standalone Test Suite (`bun test`)** | **38 pass / 0 fail** (395 assertions, `30.31s`) | **38 pass / 0 fail** (394 assertions, `0.91s`) | **38 pass / 0 fail** (394 assertions, `1.66s`) |
| **Typecheck (`tsc --noEmit`)** | Exit `0` | Exit `0` | Exit `0` |
| **Bilingual CLI (`--lang en` & `zh`)** | `--help` & `feature list` verified | `--help` & `feature list` verified | `--help` & `feature list` verified |
| **Per-Feature & Full CLI Lifecycle** | `setup --preset unattended`, `feature list` (9), `feature config` (`outputCapBytes=6000`, `keepalive enabled=true`), `feature uninstall/install stop-guard`, `doctor --json` (`6/6` tools), `uninstall --yes`: exit `0`, user hooks & `AGENTS.md` prose intact | `setup --preset unattended`, `feature list` (9), `feature config` (`outputCapBytes=6000`, `keepalive enabled=true`), `feature uninstall/install stop-guard`, `doctor --json` (`6/6` tools), `uninstall --yes`: exit `0`, user hooks & `AGENTS.md` prose intact | `setup --preset unattended`, `feature list` (9), `feature config` (`outputCapBytes=6000`, `keepalive enabled=true`), `feature uninstall/install stop-guard`, `doctor --json` (`6/6` tools), `uninstall --yes`: exit `0`, user hooks & `AGENTS.md` prose intact |
| **Command Output Filter (`<= 7.9 KB`)** | PowerShell UTF-8: exit code `42` preserved, 500-line/CJK output trimmed to `7,874 B` | POSIX `/bin/sh`: exit code `42` preserved, CJK/ANSI output trimmed to `7,872 B` | BSD `/bin/sh`: exit code `42` preserved, CJK/ANSI output trimmed to `7,872 B` |
| **Permission Gate & Symlink Escape Defense** | NTFS junction new-file escape → `ask`; self-protection → `deny`; `npm run deploy` → `ask`; internal summarizer → `allow` | Linux symlink new-file escape → `ask`; self-protection → `deny`; `npm run deploy` → `ask`; internal summarizer → `allow` | APFS symlink new-file escape → `ask`; self-protection → `deny`; `npm run deploy` → `ask`; internal summarizer → `allow` |
| **Tier 2 Headless Daemon (`daemon --once --json`)** | Live isolated `hc` (`agy` + shell pane): exit `0`, `ok=true, total=2, agy=1, skippedNonAgy=1` | Live isolated `hc` (`agy` + shell pane): exit `0`, `ok=true, total=2, agy=1, skippedNonAgy=1` | Live isolated `hc` (`agy` + shell pane): exit `0`, `ok=true, total=2, agy=1, skippedNonAgy=1` |
| **User Config Isolation** | Real `~/.gemini/config/` untouched (`0` mutations) | Real `~/.gemini/config/` untouched (`0` mutations) | Real `~/.gemini/config/` untouched (`0` mutations) |

---

## 2. Live `agy 1.5.19` Hook, Security & Boundary Verification

- **Standalone boundary**: Confirmed `bin/` and `src/` have **0** upstream Ovis imports and zero external repository references.
- **Transparent command output rewriting**: Confirmed live in an isolated temporary workspace that the pre-tool output filter rewrites noisy commands cleanly while executing the target command and preserving exact exit codes (`0` and non-zero `42`).
- **Hook precedence & chaining**: Verified `deny > force_ask > ask > allow`, downstream hooks inspecting the rewritten command, and explicit `{"decision":"allow"}` emission when running internal compaction summarization.
- **Self-protection & SSRF defense**: Verified hard-denial of writes to `.gemini/config/hooks.json`, `.agents/hooks.json`, hook script directories, and `.git/{config,hooks}`, blocking of `LD_PRELOAD`/`NODE_OPTIONS`/`GIT_SSH_COMMAND` environment injection, PowerShell `-EncodedCommand`/`-ExecutionPolicy Bypass`, `git push -f` (including global flags like `git -C . push -f`), and cloud metadata SSRF endpoints (`169.254.169.254`, `metadata.google.internal`, `[fd00:ec2::254]`).
- **Bounded stop & subagent guards**: Verified immediate JSON-EOF stdin handling, 3-retry cap + git diff SHA-256 no-progress stall release in `stop-guard`, and `340k` warning / `400k` termination in `subagent-guard`.
- **Incremental cloud safety log scanner**: Verified byte-offset tracking, duplicate log deduplication, interleaved log splitting, secret redaction (`Bearer`, `api_key`), `sir_flash_lite` 5-hour cliff alerting (`4,400/5h`), and `severe_internal_risks_agy` burst alerts.

---

## 3. Tier 3 Ovis Download, Patch, Build & Browser End-to-End Verification

### 3.1 Clean-Room Ovis Patcher Lifecycle (`agy-fixpack ovis`)
- **`ovis install`**: Cloned upstream `devswha/ovis` (`df6bd8ab`), synced `plugins/agy-fixpack/`, applied `patches/ovis-host.patch`, installed dependencies, and built cleanly (`bun run build` exit `0` in `9.91s`).
- **Minimal Host Patch Diff**: Strictly **5 files, 16 insertions, 0 deletions** (`server/agy-store.ts` +3, `server/conversation.ts` +4, `server/dispatch.ts` +4, `server/index.ts` +3, `src/App.tsx` +2).
- **Patched Ovis Validation**: `bun run typecheck` exited `0`, `bun run build` exited `0` (`10.58s`), and Tier 3 plugin tests (`host-contract.test.ts` + `segment-splicer.test.ts`) passed **7 / 7** (62 assertions, `3.99s`).
- **`ovis status` & `ovis uninstall`**: Reported `patch=true, plugin=true, built=true`, then cleanly reverted `patches/ovis-host.patch` (`git status --porcelain` empty) and removed `plugins/agy-fixpack/`.

### 3.2 Browser End-to-End Verification (Chrome `1440×900`)

Executed against a production Ovis build connected to an isolated `hc` test daemon containing one live `agy` pane (bound Gemini 4 transcript at `184.2k / 400.0k` tokens, `88%` cache hit rate) and one plain shell pane:

| Scenario | Verified Outcome |
| :--- | :--- |
| **`agy` HUD Visibility** | `ContextControlBar` rendered `184.2k / 400.0k`, `Gen #1`, `Cache 88%`, `Pre: idle`, `Keepalive OFF (195s)` (tooltip: `model: gemini-4 · interval: 195s`), and all action buttons. |
| **Non-`agy` Pane Isolation** | Switching to the plain shell pane reported `eligible: false`, removed all HUD and sidebar controls (`0` elements), and suppressed `Alt+P` / `Alt+Shift+E` shortcuts. |
| **Workspace Explorer** | Lazy tree expanded with Git badges (`M`, `?`); opening a file rendered inside Ovis's native File Viewer with zero z-index overlap. |
| **Global Search (`Alt+Shift+F`)** | Searching a symbol and clicking a match opened the File Viewer directly at the highlighted target line (`:12`). |
| **Git Changes** | Clicking a modified file opened Ovis's native Diff Viewer showing working-tree additions. |
| **Quick Open (`Alt+P`)** | Opened, filtered workspace files, dismissed cleanly on `Escape`, and opened selected files on `Enter`. |
| **Settings Modal (Install & Uninstall)** | Verified all 3 summarizer options, `7.9 KB` default output filter, zero deprecated choices, one-click `unattended` install (`200 OK`, 4 hooks + rules created in isolated `HOME`, Runtime tab auto-refreshed to `400000` cap / `195s`), and one-click Clean Uninstall (`200 OK`, all hooks & rules removed). |
| **Stability & Hygiene** | **0 console errors**, **0 page errors**, and user's real configuration remained untouched. |
