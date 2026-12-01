// /clear rotation confirmed by the new conversation directory (real agy fires SessionStart only with the first
// prompt of the new session). Developer self-check only, not acceptance evidence.
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeCompactionForPane, readUserMessagesAfter } from "../src/core/compaction/controller.ts";
import { AgyFixpackState } from "../src/core/state.ts";
import type { HerdrPane } from "../src/shared/types.ts";

describe("compaction: /clear rotation without an immediate SessionStart (V2 CP-02)", () => {
  it("injects the handoff once a new conversation directory appears after /clear", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-rot-"));
    try {
      const brain = join(root, "brain");
      const oldDir = join(brain, "11111111-aaaa-bbbb-cccc-000000000001", ".system_generated", "logs");
      mkdirSync(oldDir, { recursive: true });
      const oldTx = join(oldDir, "transcript_full.jsonl");
      writeFileSync(oldTx, JSON.stringify({ type: "USER_INPUT", content: "Build the parser" }) + "\n" + JSON.stringify({ type: "PLANNER_RESPONSE", usage: { input_tokens: 140_000, output_tokens: 10 } }) + "\n");
      const ws = join(root, "ws");
      mkdirSync(ws, { recursive: true });
      const store = new AgyFixpackState(join(root, "state"), { persist: true });
      store.updateConfig({ contextCap: 100_000, summarizer: { ...store.getConfig().summarizer, backend: "agy-cli" } });
      store.observePaneSession("p1", "11111111-aaaa-bbbb-cccc-000000000001", oldTx, ws);
      const pane: HerdrPane = { workspace_id: "w", tab_id: "t", pane_id: "p1", agent: "agy", agent_status: "idle", cwd: ws, foreground_cwd: ws };
      const sent: string[] = [];
      const res = await executeCompactionForPane(pane, {
        manual: true,
        deps: {
          store,
          customSummarizeFn: async () => "## Objective\nBuild the parser",
          sendCommand: async (_p, cmd) => {
            sent.push(cmd);
            if (cmd === "/clear") mkdirSync(join(brain, "22222222-aaaa-bbbb-cccc-000000000002"), { recursive: true });
          },
          sendLine: async (_p, line) => { sent.push(line); },
          resolveSession: async () => "11111111-aaaa-bbbb-cccc-000000000001", // SessionStart has not fired yet
          getPaneStatus: async () => "idle",
          sleep: async () => {},
        },
      });
      expect(res.ok).toBe(true);
      expect(sent.some((l) => l.includes("AGY-FIXPACK HANDOFF"))).toBe(true);
      expect(store.getPane("p1")?.sessionId).toBe("22222222-aaaa-bbbb-cccc-000000000002");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("collects genuine user messages that arrived after the summary snapshot (CP-07)", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-fp-late-"));
    try {
      const tx = join(root, "t.jsonl");
      writeFileSync(tx, [
        { step_index: 3, type: "USER_INPUT", content: "<USER_REQUEST>\nold\n</USER_REQUEST>" },
        { step_index: 5, type: "USER_INPUT", content: "<USER_REQUEST>\n[AGY_FIXPACK_COMPACT_SUMMARIZE:x] write summary\n</USER_REQUEST>" },
        { step_index: 7, type: "USER_INPUT", content: "<USER_REQUEST>\nremember marker ALPHA-99\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>" },
      ].map((o) => JSON.stringify(o)).join("\n") + "\n");
      expect(readUserMessagesAfter(tx, 4)).toEqual(["remember marker ALPHA-99"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
