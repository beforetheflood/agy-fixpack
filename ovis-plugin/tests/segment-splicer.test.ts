import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationTurn } from "../../../shared/protocol.ts";
import type { RecognizedConversation } from "../../../server/conversation-shared.ts";
import { COMPACT_SUMMARIZE_MARKER_PREFIX, KEEPALIVE_MARKER_PREFIX } from "../shared/types.ts";
import { AgyFixpackState } from "../core/state.ts";
import { filterKeepaliveTurns, transformAgyConversationAnswer } from "../server/segment-splicer.ts";
import { extractCompactionBundle } from "../core/compaction/extractor.ts";

describe("segment-splicer: keepalive filtering, multi-gen stitching, 400k context ring", () => {
  it("filters out keepalive ping turns and immediate OK assistant acknowledgements", () => {
    const turns: ConversationTurn[] = [
      { role: "user", ts: "2026-11-28T00:00:00Z", parts: [{ kind: "text", text: "Implement feature X" }] },
      { role: "assistant", ts: "2026-11-28T00:00:05Z", parts: [{ kind: "text", text: "Working on feature X." }] },
      { role: "user", ts: "2026-11-28T00:05:00Z", parts: [{ kind: "text", text: `${KEEPALIVE_MARKER_PREFIX}t1] Reply with OK` }] },
      { role: "assistant", ts: "2026-11-28T00:05:02Z", parts: [{ kind: "text", text: "OK" }] },
      { role: "user", ts: "2026-11-28T00:06:00Z", parts: [{ kind: "text", text: "Now run tests" }] },
    ];
    const filtered = filterKeepaliveTurns(turns);
    expect(filtered.length).toBe(3);
    expect(filtered.some((t) => JSON.stringify(t).includes(KEEPALIVE_MARKER_PREFIX))).toBe(false);
    expect(filtered[2]?.parts[0]).toEqual({ kind: "text", text: "Now run tests" });
  });

  it("strips COMPACT_SUMMARIZE user turn plus all contiguous assistant narration/tool turns and excludes them from L0/degraded transcript", () => {
    const turns: ConversationTurn[] = [
      { role: "user", ts: "2026-11-28T00:00:00Z", parts: [{ kind: "text", text: "Real user work" }] },
      { role: "assistant", ts: "2026-11-28T00:00:05Z", parts: [{ kind: "text", text: "Done with real work." }] },
      { role: "user", ts: "2026-11-28T00:10:00Z", parts: [{ kind: "text", text: `${COMPACT_SUMMARIZE_MARKER_PREFIX}abc] Write summary` }] },
      { role: "assistant", ts: "2026-11-28T00:10:02Z", parts: [{ kind: "text", text: "Sure, I will write the handoff summary now." }] },
      { role: "assistant", ts: "2026-11-28T00:10:04Z", parts: [{ kind: "text", text: "SUMMARY_WRITTEN" }] },
      { role: "user", ts: "2026-11-28T00:11:00Z", parts: [{ kind: "text", text: "Next real message" }] },
    ];
    const filtered = filterKeepaliveTurns(turns);
    expect(filtered.length).toBe(3);
    expect(filtered.some((t) => JSON.stringify(t).includes("SUMMARY_WRITTEN") || JSON.stringify(t).includes("handoff summary now"))).toBe(false);

    const rawJsonl = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Fix src/real.ts" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Editing real.ts", tool_calls: [{ name: "edit_file", args: { Path: "src/real.ts" } }] }),
      JSON.stringify({ step_index: 2, type: "USER_INPUT", status: "DONE", content: `${COMPACT_SUMMARIZE_MARKER_PREFIX}z9] Write handoff` }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "Writing summary", tool_calls: [{ name: "write_file", args: { Path: "/state/agy-fixpack/handoffs/p1-insession-1.md" } }] }),
      JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", content: "permission error writing handoff", error: "blocked" }),
    ].join("\n");
    const bundle = extractCompactionBundle({ transcriptPath: "/fake/t.jsonl", rawJsonl });
    expect(bundle.l0.modifiedFiles).toEqual(["src/real.ts"]);
    expect(bundle.l0.recentErrors).toEqual([]);
    expect(bundle.degradedTranscript).not.toContain("p1-insession-1.md");
    expect(bundle.degradedTranscript).not.toContain("Writing summary");
  });

  it("splices prior generation segments with compact divider cards and injects 400k context window", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-splice-"));
    try {
      const store = new AgyFixpackState(dir);
      const seg1Path = join(dir, "gen1.jsonl");
      const seg2Path = join(dir, "gen2.jsonl");

      writeFileSync(
        seg1Path,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Gen 1 question" }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Gen 1 answer", input_tokens: 395_000, cache_read_tokens: 5_000 }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        seg2Path,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Gen 2 continuation" }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Gen 2 answer", input_tokens: 12_000, cache_read_tokens: 18_000 }),
        ].join("\n") + "\n",
      );

      store.observePaneSession("pane-agy-1", "sess-1", seg1Path);
      store.attachSegmentSummary("pane-agy-1", "sess-1", "## Objective\nCompacted Gen 1 cleanly.", 400_000, 30_000);
      store.observePaneSession("pane-agy-1", "sess-2", seg2Path);

      const baseAnswer: RecognizedConversation = {
        source: "agy-transcript",
        turns: [
          { role: "user", ts: null, parts: [{ kind: "text", text: "Gen 2 continuation" }] },
          { role: "assistant", ts: null, parts: [{ kind: "text", text: "Gen 2 answer" }] },
        ],
        metadata: { model: "Gemini 4 Neon", reasoning_effort: "high" },
        cursor: null,
        history_id: "hist-2",
        version: "v2",
      };

      const out = transformAgyConversationAnswer("pane-agy-1", seg2Path, "sess-2", {}, baseAnswer, store);
      expect(out.metadata.context).toEqual({ used: 30_000, window: 400_000 });
      const compactTurn = out.turns.find((t) => t.parts.some((p) => p.kind === "compact"));
      expect(compactTurn).toBeDefined();
      const compactPart = compactTurn!.parts.find((p) => p.kind === "compact");
      expect(compactPart && compactPart.kind === "compact" ? compactPart.tokens_before : null).toBe(400_000);
      expect(out.turns.some((t) => JSON.stringify(t).includes("Gen 1 question"))).toBe(true);
      expect(out.turns.some((t) => JSON.stringify(t).includes("Gen 2 answer"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
