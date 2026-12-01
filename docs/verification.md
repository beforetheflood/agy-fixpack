# Verification Status

> The pre-2026-12 report that used to live here was based largely on mocked hooks and synthetic payloads and did not hold up in real use. It has been replaced by the real-environment results below.

## 2026-12 rework — real-environment acceptance (Linux)

Method: independent verifiers (no access to the implementation) drove the real `agy` 1.5.20 CLI exactly like a user — TUI through tmux or an isolated herdr core, headless `agy -p`, real `setup` / `feature` / `doctor` / `uninstall` — in isolated `HOME` directories, collecting screen captures, transcripts, decision logs and file hashes as evidence. Three rounds were run; every failure was fixed and re-tested.

| Area | Result |
|---|---|
| Install / configure / uninstall (byte-level idempotency, created files removed again) | Pass |
| Permission gate L0 / L1 / grey zone (native or L2) incl. symlink and glob escapes | Pass |
| L2 judge (fallbacks, timeouts, cache, user-intent citation) | Pass; latency p50 ≈ 2.3 s, p95 ≈ 5.3 s on a local gateway (cache hits ≈ 20 ms) |
| Stop guard (3-retry cap, stall release, logged reasons) | Pass |
| doctor (health findings with fixes, `toolPermission=strict` warning) | Pass |
| Status line (layouts, NO_COLOR, real Tier-2 state) | Pass |
| agy-shim routing, exit codes, `AGY_FIXPACK_BYPASS` | Pass |
| TUI compaction (precompute, `/clear` hand-off, 4-layer handoff, three generations, input during compaction) | Pass |
| Headless `-p` relay (in-session summary + fallback, verbatim task, resume IDs, JSON output) | Pass |
| Output filter (plain-text wrapper, failure lines + exit codes, no approval bypass) | Pass |
| Keepalive incl. Idle-to-Compact | Pass for cadence, cache hit, suppression, max pings, Idle-to-Compact; the 120 s downgrade / cold abort paths were not reached naturally |
| Cloud safety monitor (evaluation counting, no false CRITICAL) | Pass |

Not yet verified on real machines: Windows (PowerShell 5.1 / 7, cmd, user PATH handling, output-filter allow rule with the Windows wrapper) and macOS. Their command parsing is covered by tests only.

## Real `agy` behaviour this project relies on (verified)

- PreToolUse `allow` is neutral (agy's own Agent Mode / tool permission decides); `auto_approve` approves; several hooks merge most-restrictive-wins (`deny` > `ask` > `auto_approve` > `allow`).
- Commands rewritten by a hook `overwrite` run outside agy's terminal sandbox; a managed `permissions.allow` rule in `settings.json` is required for the output filter.
- agy's own cloud monitor flags encoded (e.g. base64) command payloads as obfuscation, so wrappers stay plain text.
- `/clear` creates the new conversation immediately, but `SessionStart` fires only with the next prompt.
- Out-of-workspace reads/edits can still prompt in the default mode even after `auto_approve`; `toolPermission: "strict"` overrides every hook approval.
