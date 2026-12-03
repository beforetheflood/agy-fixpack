# Native `/compact` vs. `agy-fixpack` 4-Layer Compaction Benchmarks

All benchmarks below were measured live on `agy 1.5.19` with the model held constant on `Gemini 4 Hydrogen (Medium)` (`gemini-4-hydrogen-medium`).

> Historical. These numbers led to the earlier `/clear` + 4-layer handoff design (Arm 1) and the removed `agy-cli` summarizer backend (Arm 2). agy-fixpack now uses agy's native compaction (Arm 0) at a configurable threshold (`AGY_CLI_AUTO_COMPACT_OVERRIDE`) and adds the missing workspace state after each `CHECKPOINT` (see section 2 of `docs/design-ideas.md`). The measurements are kept as a record of why.

---

## 1. Anatomy of Native `agy 1.5.19` Compaction (`CHECKPOINT`)

Direct inspection of a real **506,356-token** native auto-compaction (`Step 361`, `type: "CHECKPOINT"`, `2.06 MB` `transcript_full.jsonl`) and a controlled manual `/compact` run surfaced these limitations:

1. **Unconfigurable >500k auto-trigger**: Native auto-compaction did not fire until **506,356 tokens** (peaking at `512,544` tokens), with no user-configurable cap.
2. **Observed non-deterministic manual `/compact` failure**: On the first manual `agy -r <id> -p "/compact"` in Arm 0 (`Step 16`), `agy` did **not** emit a `CHECKPOINT` step — it answered `/compact` as ordinary chat (`PLANNER_RESPONSE`, `input_tokens: 24,806`, `cache_read_tokens: 0`), causing context to **grow** from `23,461` → `25,952` tokens. A second `/compact` invocation (`Step 24`) finally emitted a `CHECKPOINT`.
3. **No deterministic workspace snapshot**: In the 506k `CHECKPOINT`, exact `git status` and `git diff --stat` were absent; dirty and untracked files relied solely on LLM memory.
4. **No verbatim 20k user tail**: Long sessions shorten `# User Requests` into summaries rather than preserving exact recent constraints verbatim.

On the positive side, native `CHECKPOINT` hits implicit prefix cache very effectively (`506,357 / 512,544 = 98.8%` on the 506k live session; `25,509 / 28,334 = 90.0%` on the controlled benchmark) and preserves live subagent handles.

---

## 2. Controlled 3-Arm A/B/C Comparison

**Workload**: A 3-turn session in a real Git repository featuring an 18 KB specification with a buried Turn-1 constraint (`X-Ledger-Idem-V3-Strict`), a real file modification (`src/payment/retry_policy.ts:88`), a new untracked file (`src/payment/lock.ts`), a failing test command (`Expected backoff <= 4321, received 5100`), a rejected architecture decision (Redis Lua → Postgres advisory lock `#7781`), an immutable file constraint (`migrations/0001_init.sql`), and Turn-3 verbatim wire/exit-code requirements (`retry_window_ms_v2`, exit code `42`).

| Metric | Arm 0: Native `agy` `/compact` | Arm 1: `agy-fixpack` `in-session-cached` | Arm 2: `agy-fixpack` `agy-cli` (Sandboxed) |
| :--- | :--- | :--- | :--- |
| **Compaction reliability** | Attempt 1 failed to emit `CHECKPOINT` (`23.5k → 26.0k`); Attempt 2 succeeded | Deterministic `/clear` + 4-layer handoff on 1st try | Deterministic `/clear` + 4-layer handoff on 1st try (`usedFallback: false`) |
| **Summarize / compact time** | `24.6s` (Attempt 2) | `22.0s` | `25.1s` (`44.7s` on real 504k-token transcript) |
| **Prefix cache hit during summary** | **90.0%** (`25,509 / 28,334`; `98.8%` on 506k session) | **85.1%** (`22,131 / 26,006`; `79.3%–83.0%` on multi-turn runs) | Off-thread (supports `cap - 60k` precompute for ~0s wait at cap) |
| **Handoff / checkpoint size** | `9,113` chars (`23,245` chars on 506k live) | `5,545` chars (`L1: 2,975` + `L0/L2/L3`) | `6,216` chars (`L1: 3,646` + `L0/L2/L3`) |
| **Post-compaction input tokens** | ~`23.8k` on 506k live (`16.5k` quiz delta) | **15,879 tokens** | **16,074 tokens** |
| **Post-compaction quiz latency** | `11.8s` | `15.2s` (includes `read_file` handoff) | `15.1s` (includes `read_file` handoff) |
| **10-probe blind recall score** | **10 / 10 (100%)** | **10 / 10 (100%)** | **10 / 10 (100%)** |
| **L0 deterministic `git status/diff`** | No | **Yes** | **Yes** |
| **L2 verbatim 20k user tail** | No (truncated on long sessions) | **Yes** | **Yes** |
| **Prompt-injection sandbox (`pwned.txt` in transcript)** | N/A | N/A (live session) | **Blocked** (`--mode plan --sandbox`, `23.9s`, `4/4` canaries kept, `0` files created) |
| **Subagent handle & log retention** | Live handles preserved | L0 extracts all `conversationId`, `role`, `status`, and `logPath` | L0 extracts all `conversationId`, `role`, `status`, and `logPath` |

---

## 3. Takeaway

- **Configurable cap (`30k–450k`, default `400k`).** The ceiling stays below agy's native ~506k auto-compaction, so the two do not race; native compaction remains the fallback when a handoff summary is not written.
- **In-session summary (Arm 1)** reached the same 10/10 recall as native `/compact` while reusing most of the warm prompt cache (85.1%), and adds what native compaction lacks: exact git state and commands (`L0`), the verbatim user tail (`L2`) and a transcript pointer (`L3`).
- **The sandboxed `agy-cli` backend (Arm 2)** isolated the summarizer from prompt injection in the transcript but gave no better recall at higher cost (a second, cold session). It was removed together with the OpenAI-compatible backend, the placeholder fallback and background precompute.
- Users who need live in-memory subagent mailboxes across compaction can set `strategy: "native-compact"` and keep the configurable cap, keepalive and status line.
