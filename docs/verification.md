# Verification Status

This page separates what has been tested against the real `agy` CLI from what is covered only by unit tests. An earlier report based mostly on mocked hooks and synthetic payloads was dropped because it did not hold up in real use.

## Linux: real-`agy` end-to-end rounds

Method: independent verifiers without access to the implementation used the real `agy` 1.5.20 CLI the way a user would — the TUI through tmux or an isolated herdr core, headless `agy -p`, and real `setup` / `feature` / `doctor` / `uninstall` — in isolated `HOME` directories, collecting screen captures, transcripts, decision logs and file hashes as evidence. Three rounds were run; every failure was fixed and re-tested.

| Area | Result |
|---|---|
| Install / configure / uninstall (byte-level idempotency, created files removed again) | Pass |
| Permission gate L0 / L1 / grey zone (native or L2), including symlink and glob escapes | Pass |
| L2 judge (fallbacks, timeouts, cache, user-intent citation) | Pass; latency p50 ≈ 2.3 s, p95 ≈ 5.3 s on a local gateway (cache hits ≈ 20 ms) |
| Stop guard (3-retry cap, stall release, logged reasons) | Pass |
| `doctor` (findings with fixes, `toolPermission=strict` warning) | Pass |
| Status line (layouts, `NO_COLOR`, real Tier-2 state) | Pass |
| agy-shim routing, exit codes, `AGY_FIXPACK_BYPASS` | Pass |
| Output filter (plain-text wrapper, failure lines and exit codes, no approval bypass) | Pass |
| Keepalive and Idle-to-Compact | Pass for cadence, cache hit, suppression, max pings and Idle-to-Compact; the `120s` downgrade and cold-abort paths did not occur naturally during the runs |
| Cloud safety monitor (evaluation counting, no false CRITICAL) | Pass |

These rounds also covered the earlier `/clear` + 4-layer handoff compaction and the `-p` relay; both have since been replaced by agy's native compaction. The native-compaction design is covered by the real-`agy` checks listed below.

## Linux: native-compaction checks (agy 1.5.22)

Run by the developer, not by an independent verifier, against the real `agy` 1.5.22 with `gemini-4-hydrogen-low`, using an isolated herdr core and a temporary state directory:

| Area | Result |
|---|---|
| `-p` through the wrapper with a `30k` cap | Pass: agy compacted twice inside one turn, each a `CHECKPOINT` in the same conversation; one post-compaction state message after each (git status, diff stat, edited file); answer correct |
| Plain terminal through the wrapper | Pass: the agy in the new pane had `AGY_CLI_AUTO_COMPACT_OVERRIDE` from the configured cap; detaching, closing the terminal and `kill -9` of the wrapper each ended the pane with nothing left running |
| `agy -c` after leaving | Pass: resumed the previous conversation; the pane binding was filled in by `PreInvocation` (no `SessionStart` on resume) |
| Idle-to-Compact | Pass: after the last ping the daemon sent `/compact`; agy compacted `46k → 17k` in 7 s; the state message was injected once on the next model call |
| Keepalive while a background task runs (agy 1.5.23) | Pass: `sleep 420` went to a background task and herdr reported `working` throughout; 3 min 39 s after the last model request the daemon pinged, the model answered `OK` at once (9289 cached / 2189 uncached tokens), the task kept running and agy woke the agent with its result |
| `/compact` while a background task runs, then the task wakes the agent (agy 1.5.23) | Pass: `lastUserInput` was still `/compact` on the woken turn; the state message (git status, diff stat) was injected once, before the task's result reached the model |
| Idle-to-Compact compacts once (agy 1.5.23) | Pass: one ping, then one `/compact` (56k context); in the next 9 minutes no further ping or `/compact` although the CHECKPOINT carries the pre-compaction usage and the cooldown is 90 s (the field report saw a second `/compact` after 90 s) |

Not yet re-tested on Windows.

## Windows: real-machine re-test

The project owner re-tested on a real Windows machine after the Windows-specific changes below, and the test passed:

- the `agy-shim` (`agy.ps1` / `agy.cmd`) and editing the user `PATH` in `HKCU\Environment` without expanding `%VAR%` entries;
- quote-free hook and status-line commands (8.3 short path, or a launcher script in the state directory);
- the output-filter statement and its `permissions.allow` rule under PowerShell, with `[agy-fixpack: exit code N]` for non-zero exits;
- background processes started without a console window, and the daemon started outside the job object herdr puts each pane in, so closing a pane does not stop it;
- `AGY_FIXPACK_BYPASS` not being inherited by herdr or the daemon.

## macOS: unit tests only

macOS has not been tested on a real machine. Command parsing (bash/zsh) and path handling are shared with Linux and covered by unit tests, but nothing macOS-specific has been checked against a real `agy`.

## Real `agy` behaviour this project relies on (verified)

- PreToolUse `allow` is neutral (agy's own Agent Mode / tool permission decides); `auto_approve` approves; several hooks merge most-restrictive-wins (`deny` > `ask` > `auto_approve` > `allow`).
- Commands rewritten by a hook `overwrite` run outside agy's terminal sandbox; a managed `permissions.allow` rule in `settings.json` is needed for the output filter.
- agy's own cloud monitor flags encoded (e.g. base64) command payloads as obfuscation, so wrappers stay plain text.
- `/clear` creates the new conversation immediately, but `SessionStart` fires only with the next prompt.
- Resuming a conversation (`--conversation <id>`, `-c`) fires no `SessionStart`; `PreInvocation` still fires before every model call.
- `AGY_CLI_AUTO_COMPACT_OVERRIDE` sets agy's compaction threshold (agy 1.5.22): with `40K` a `-p` run compacted twice inside one turn, each a `CHECKPOINT` step in the same transcript and conversation ID, and still answered correctly.
- `/compact` writes a `CHECKPOINT` in the same conversation and keeps the screen history; the `/compact` input itself fires `PreInvocation` before the checkpoint exists.
- A `PreInvocation` `injectSteps` system message persists in the conversation: asked a later turn, the model recalled a value it contained. It does not appear in the TUI.
- A message typed while agy is running a step is queued until that step ends and then handled within the running task; a command agy moves to a background task leaves the pane idle, and the task's completion wakes the agent.
- `hc run` starts the pane with the herdr server's environment, not the caller's.
- `agy -c` picks the main conversation, not a subagent's, even when the subagent's conversation is newer.
- A subagent fires `SessionStart` / `PreInvocation` / `Stop` from the parent's process (same pane environment) with its own `conversationId` and `lastUserInput: ""`; the main conversation always carries the prompt there. The `statusLine` payload keeps the main conversation's `conversation_id` while subagents run.
- agy runs its tool commands with `TERM=dumb`, `PAGER=cat`, `GIT_PAGER=cat`.
- Out-of-workspace reads/edits can still prompt in the default mode even after `auto_approve`; `toolPermission: "strict"` overrides every hook approval.
- On Windows, agy runs hook and `statusLine` commands through `cmd.exe /c`, where double-quoted paths break.
