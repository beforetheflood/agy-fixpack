# Why Not Alternatives?

Before settling on the current design (Tier 1: agy hooks, status line and rules; Tier 2: a `herdr`-based runtime plus the headless `-p` compaction relay), we evaluated seven other integration paths and ruled each out for engineering or licensing reasons.

---

## 1. ACP Clients Direct-Connecting to `agy acp`
- **Issue**: Testing `agy acp` (1.5.18+) revealed protocol-level concurrency and background-task limitations:
  - Sending a prompt while another turn is active immediately rejects with `-32003 (session_busy)`.
  - Once the main turn reaches `IDLE`, `agy acp` closes `streamFence`, severing reactive wakeups from dispatched background tasks and subagents; subsequent client prompts interrupt active background work.
- **Why `herdr` + native `agy` instead**: Running native `agy` inside a `herdr` (`hc`) pane keeps `agy`'s own prompt queue, subagent wakeups and `hooks.json` lifecycle intact. When you are already inside a `herdr` pane, agy simply runs in that pane.

---

## 2. Official Antigravity Desktop 2.0
- **Issue**:
  - Locks each UI window 1:1 to a single `conversationId`, preventing seamless multi-generation `/clear` compaction within one continuous thread.
  - Enforces a cloud small-model review pass (`sir_flash_lite`) on Auto actions that cannot be disabled, burning extra quota and still falling back to manual approvals on edge cases.
- **What `agy-fixpack` does instead**: Keeps the native CLI and decides locally with the L0–L3 `PreToolUse` gate (optionally with the L2 LLM judge), while monitoring `cli-*.log` for `sir_flash_lite` volume limits (`4,400 / 5h`) and `severe_internal_risks_agy` bursts.

---

## 3. Official Google Antigravity Python SDK
- **Issue**: Only supports pay-as-you-go `GEMINI_API_KEY` or Vertex AI billing; it does not use standard Antigravity subscription quotas.

---

## 4. Direct `.db` / Transcript Forking or Rewriting
- **Issue**: Directly mutating Antigravity's internal database or rewriting active `transcript_full.jsonl` files in place couples the harness to undocumented internal storage schemas and risks corruption across CLI updates.
- **What `agy-fixpack` does instead**: Treats `agy` as the only writer of its transcripts (read-only telemetry + `SessionStart` hook binding). Interactive sessions compact via `/clear` plus a 4-layer handoff prompt; headless `agy -p` runs stop at the cap via `PreInvocation` and continue in a new generation, with `--conversation` IDs mapped across generations.

---

## 5. `/btw` Side-Queries Instead of Compaction
- **Issue**: Ephemeral side-queries avoid polluting the main thread for one-off questions, but they do not bound or reset a growing working session during multi-hour coding runs.

---

## 6. Binary Patching or Third-Party Reverse Proxies
- **Issue**: Modifying `agy` binaries or routing traffic through unofficial reverse proxies violates the Google Antigravity Terms of Service and risks account suspension.
- **What `agy-fixpack` does instead**: Uses only the official `hooks.json` / `settings.json` (`statusLine`) extension points, documented CLI flags, local PTY input and read-only log parsing.

---

## 7. Bundling External MCP Output Wrappers or Non-MIT Plugins
- **MCP schema cost at turn 0**: External MCP servers add tool definitions to every conversation's system prefix, using context before any work starts. `agy-fixpack`'s built-in `output-filter` rewrites noisy commands in `PreToolUse` instead, adds no tool schemas, and caps output at `<= 7,900 B` (`<= 8,800 B` inline).
- **License hygiene**: `mksglu/context-mode` uses Elastic License 2.0 (ELv2, source-available) and `Antigravity-agy-cmd` is unlicensed, so neither can be part of an MIT distribution. `agy-fixpack` contains only its own MIT code, including its built-in `output-filter`.
