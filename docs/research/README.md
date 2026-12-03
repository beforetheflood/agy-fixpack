# `agy-fixpack` Research & Engineering Notes

These notes document the empirical measurements, protocol findings, and architectural tradeoffs behind `agy-fixpack`.

| Document | Focus |
| :--- | :--- |
| [`why-not-alternatives.md`](why-not-alternatives.md) | Why `agy-fixpack` uses native `agy` + `herdr` PTY control + decoupled Tier 1/Tier 2 hooks instead of ACP, Desktop 2.0, the Python SDK, direct `.db`/transcript edits, `/btw` side-queries, binary patching or external MCP wrappers. |
| [`compaction-benchmarks.md`](compaction-benchmarks.md) | Anatomy of native `agy` `CHECKPOINT` compaction (`~506k` trigger) and controlled 3-arm A/B/C benchmarks behind the earlier 4-layer handoff design (historical; compaction now uses agy's native mechanism). |
| [`cache-ttl-study.md`](cache-ttl-study.md) | Empirical prefix-cache survival measurements across idle intervals, Gemini 4 vs. Claude TTL modeling, request-timestamp anchoring, and the keepalive feedback loop. |
