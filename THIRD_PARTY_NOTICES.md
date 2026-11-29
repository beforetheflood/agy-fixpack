# Third-Party Notices & Attributions

`agy-fixpack` is released under the **MIT License** (see [`LICENSE`](LICENSE)).

Every source file in `agy-fixpack` was authored cleanly from scratch under MIT. No source-available, ELv2, or unlicensed third-party code is included in this repository.

---

## Compatible Runtime Ecosystem

| Project | License | Role |
| :--- | :--- | :--- |
| [`herdrdev/herdr`](https://github.com/herdrdev/herdr) | **MIT** | Optional external terminal multiplexer (`hc`) used by Tier 2 interactive `agy-fixpack agy` sessions and `agy-fixpack daemon` for zero-double-wrapping PTY hosting and background compaction/keepalive. |
| [`devswha/ovis`](https://github.com/devswha/ovis) | **MIT** | Optional third-party frontend client for `herdr` (maintained separately outside `agy-fixpack`). |

---

## Clean-Room Architectural & Design Inspirations

No source code is vendored from the projects below; `agy-fixpack` implements compatible workflows independently under MIT:

| Project | License | Design Inspiration |
| :--- | :--- | :--- |
| [`anomalyco/opencode`](https://github.com/anomalyco/opencode) | **MIT** | Progressive multi-level transcript degradation, structured 7-section compaction template, deterministic background-work snapshot, and 60k-token background precompute lead. |
| [`openai/codex`](https://github.com/openai/codex) | **Apache-2.0** | Verbatim retention of recent user prompts (`rawUserTailTokens = 20,000`) across compaction boundaries and generation tracking concepts. |
| [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) | **MIT** | Inline output sizing insight (keeping filtered CLI outputs under the host's ~10 KB disk-spill threshold) and fast `SessionStart` workspace binding; also supported as an optional mutually-exclusive external output-reduction choice. |
| [`zou172866/Antigravity-agy-dart`](https://github.com/zou172866/Antigravity-agy-dart) | **MIT** | Failure-line extraction from large test logs, cloud rate-limit / silent-burn safety monitoring concepts, and Gemini 4 tail-recomputation ROI modeling; also supported as an optional mutually-exclusive external output-reduction choice. |
| [`oil-oil/agy-fast-io`](https://github.com/oil-oil/agy-fast-io) | **MIT** | Concise rule-file discipline (batched parallel file reads, command chaining, concise reporting) inspiring the `fastIo` rule pack. |
| [`onkarbadve/agy-auto`](https://github.com/onkarbadve/agy-auto) | **MIT** | Three-layer `PreToolUse` approval gate architecture (static hard-deny, safe workspace fast-allow, grey-zone `ask` fallback) inspiring `auto-approve`. |
| [`jtaroreh/agystack`](https://github.com/jtaroreh/agystack) | **MIT** | Subagent context isolation and structured handoff patterns inspiring the `subagentIsolation` rule pack. |
| [`wjgoarxiv/litgravity`](https://github.com/wjgoarxiv/litgravity) | **MIT** *(brand names and logos governed separately by upstream trademark)* | Workflow guardrails and engineering discipline patterns. Zero upstream branding, logos, or source files are included. |
| [`Domush/antigravity-plugin-context-mode`](https://github.com/Domush/antigravity-plugin-context-mode) | **MIT** | Context-reduction hook concept. Architecturally superseded in `agy-fixpack` by the zero-MCP, zero-SQLite built-in `output-filter` (`<= 7.9 KB`, 0 startup token cost); legacy manifests referencing `"context-mode"` migrate automatically to `"builtin-output-cap"`. |

---

## Explicit Exclusions

To keep `agy-fixpack` strictly permissive under the **MIT License**:

- **`mksglu/context-mode` (Elastic License 2.0 / ELv2, source-available)**: Explicitly excluded. Zero ELv2 or SQLite FTS5 code from `mksglu/context-mode` is bundled, copied, or required.
- **`zou172866/Antigravity-agy-cmd` (Unlicensed)**: Explicitly excluded. Zero code from unlicensed repositories is included; `stop-guard` is an independent clean-room implementation with bounded retries and no-progress stall release.
