# Third-Party Notices & Attributions

`agy-fixpack` is released under the **MIT License** (see [`LICENSE`](LICENSE)).

All source files in `agy-fixpack` were written for this project and are released under MIT. No source-available, ELv2 or unlicensed third-party code is included in this repository.

---

## Optional Runtime Dependency

| Project | License | Role |
| :--- | :--- | :--- |
| [`herdrdev/herdr`](https://github.com/herdrdev/herdr) | **MIT** | Optional terminal multiplexer (`hc`). Tier 2 runs interactive `agy-fixpack agy` sessions in `herdr` panes, and `agy-fixpack daemon` uses it to drive compaction and keepalive. Not bundled; installed separately. |

---

## Design Inspirations

No code is taken from the projects below; `agy-fixpack` implements its own versions of these ideas under MIT:

| Project | License | Design Inspiration |
| :--- | :--- | :--- |
| [`anomalyco/opencode`](https://github.com/anomalyco/opencode) | **MIT** | Progressive multi-level transcript degradation, the structured 7-section compaction summary, and a deterministic snapshot of background work. |
| [`openai/codex`](https://github.com/openai/codex) | **Apache-2.0** | Keeping recent user prompts verbatim across compaction (now: the post-compaction message carries recent user messages that agy's summary does not quote). |
| [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) | **MIT** | Inline output sizing insight (keeping filtered CLI outputs under the host's ~10 KB disk-spill threshold) and fast `SessionStart` workspace binding. |
| [`zou172866/Antigravity-agy-dart`](https://github.com/zou172866/Antigravity-agy-dart) | **MIT** | Failure-line extraction from large test logs, cloud rate-limit / silent-burn safety monitoring concepts, and Gemini 4 tail-recomputation ROI modeling. |
| [`oil-oil/agy-fast-io`](https://github.com/oil-oil/agy-fast-io) | **MIT** | Concise rule-file discipline (batched parallel file reads, command chaining, concise reporting) inspiring the `fastIo` rule pack. |
| [`onkarbadve/agy-auto`](https://github.com/onkarbadve/agy-auto) | **MIT** | Local `PreToolUse` approval gate architecture inspiring `auto-approve` (evolved in `agy-fixpack` into L0–L3 whitelist escalation + optional L2 LLM judge). |
| [`wjgoarxiv/litgravity`](https://github.com/wjgoarxiv/litgravity) | **MIT** *(brand names and logos governed separately by upstream trademark)* | Workflow guardrails and engineering discipline patterns. No upstream branding, logos or source files are included. |
| [`Domush/antigravity-plugin-context-mode`](https://github.com/Domush/antigravity-plugin-context-mode) | **MIT** | Context-reduction hook concept. `agy-fixpack` uses its own built-in `output-filter` instead (no MCP server, no SQLite, `<= 7.9 KB`); old manifests that reference `"context-mode"` are migrated to `"builtin-output-cap"` automatically. |

---

## Explicit Exclusions

To keep `agy-fixpack` under the permissive **MIT License**:

- **`mksglu/context-mode` (Elastic License 2.0 / ELv2, source-available)**: Excluded. No ELv2 or SQLite FTS5 code from `mksglu/context-mode` is bundled, copied or required.
- **`zou172866/Antigravity-agy-cmd` (Unlicensed)**: Excluded. No code from unlicensed repositories is included; `stop-guard` is an independent implementation (bounded retries, early release when a retry makes no progress).
