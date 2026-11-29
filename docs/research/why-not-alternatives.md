# Why Not Alternatives?

Before settling on `agy-fixpack`'s 2-tier frontend-agnostic design (Tier 1 native `agy` hooks/statusline/rules + Tier 2 `herdr` PTY runtime & headless `-p` compaction relay), we evaluated seven alternative integration paths and ruled each one out for concrete engineering or licensing reasons.

---

## 1. ACP Clients Direct-Connecting to `agy acp`
- **Issue**: Testing `agy acp` (1.5.18+) revealed protocol-level concurrency and background-task limitations:
  - Sending a prompt while another turn is active immediately rejects with `-32003 (session_busy)`.
  - Once the main turn reaches `IDLE`, `agy acp` closes `streamFence`, severing reactive wakeups from dispatched background tasks and subagents; subsequent client prompts interrupt active background work.
- **Why `herdr` + native `agy` wins**: Running native `agy` inside a `herdr-core` (`hc`) PTY preserves `agy`'s native prompt queue, reactive subagent wakeups, and `hooks.json` lifecycle without protocol interruption — and reuses an existing `herdr` session without double-wrapping when already inside `herdr`.

---

## 2. Official Antigravity Desktop 2.0
- **Issue**:
  - Locks each UI window 1:1 to a single `conversationId`, preventing seamless multi-generation `/clear` compaction within one continuous thread.
  - Enforces a cloud small-model review pass (`sir_flash_lite`) on Auto actions that cannot be disabled, burning extra quota and still falling back to manual approvals on edge cases.
- **Why `agy-fixpack` wins**: Keeps native CLI execution under a deterministic local 3-layer `PreToolUse` gate while monitoring `cli-*.log` for `sir_flash_lite` volume cliffs (`4,400 / 5h`) and `severe_internal_risks_agy` bursts.

---

## 3. Official Google Antigravity Python SDK
- **Issue**: Only supports pay-as-you-go `GEMINI_API_KEY` or Vertex AI billing; it does not use standard Antigravity subscription quotas.

---

## 4. Direct `.db` / Transcript Forking or Rewriting
- **Issue**: Directly mutating Antigravity's internal database or rewriting active `transcript_full.jsonl` files in place couples the harness to undocumented internal storage schemas and risks corruption across CLI updates.
- **Why `agy-fixpack` wins**: Treats `agy` as the sole owner of its transcripts (`read-only` tail telemetry + `SessionStart` hook binding). Interactive sessions compact via `/clear` + a fresh 4-layer handoff prompt, while headless `agy -p` runs use `PreInvocation` cap-stop + 4-layer compaction relay across `--conversation` ID mappings.

---

## 5. `/btw` Side-Queries Instead of Compaction
- **Issue**: Ephemeral side-queries avoid polluting the main thread for one-off questions, but they do not bound or reset a growing working session during multi-hour coding runs.

---

## 6. Binary Patching or Third-Party Reverse Proxies
- **Issue**: Modifying `agy` binaries or routing traffic through unofficial reverse proxies violates Google Antigravity Terms of Service and carries high account-suspension risk.
- **Why `agy-fixpack` wins**: Uses only official `hooks.json` / `settings.json` (`statusLine`) extension points, documented CLI flags (`--mode plan --sandbox`), local PTY input, and read-only log parsing.

---

## 7. Bundling External MCP Output Wrappers or Non-MIT Plugins
- **MCP Turn-0 schema bloat**: External MCP servers inject extra tool definitions into every turn's system prefix, consuming context before work even starts. `agy-fixpack`'s built-in `output-filter` rewrites noisy commands transparently via `PreToolUse` with **zero** MCP tool schemas (`0` Turn-0 tokens) and caps stdout at `<= 7,900 B` (`<= 8,800 B` inline).
- **License hygiene**: `mksglu/context-mode` uses Elastic License 2.0 (ELv2, source-available) and `Antigravity-agy-cmd` is unlicensed, making both incompatible with a permissive MIT distribution. `agy-fixpack` ships 100% clean-room MIT code while allowing users to opt into MIT-licensed external integrations (`INK-Q/agy-fast`, `zou172866/Antigravity-agy-dart`) if desired.
