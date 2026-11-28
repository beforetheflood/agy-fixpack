# `agy-fixpack` Research & Engineering Notes

These notes document the empirical measurements, protocol findings, and architectural tradeoffs behind `agy-fixpack`.

| Document | Focus |
| :--- | :--- |
| [`why-not-alternatives.md`](why-not-alternatives.md) | Why `agy-fixpack` uses native `agy` + `herdr` PTY control + decoupled hooks rather than ACP, Desktop 2.0, the Python SDK, direct `.db`/transcript mutation, `/btw` side-queries, binary patching, or external MCP wrappers. |
| [`compaction-benchmarks.md`](compaction-benchmarks.md) | Anatomy of native `agy` `CHECKPOINT` compaction and controlled 3-arm A/B/C benchmarks (10-probe blind recall, prefix cache hit rates, latency, and prompt-injection sandboxing). |
| [`cache-ttl-study.md`](cache-ttl-study.md) | Empirical prefix-cache survival measurements across idle intervals, Gemini 4 vs. Claude TTL modeling, request-timestamp anchoring, and closed-loop keepalive fallback. |
