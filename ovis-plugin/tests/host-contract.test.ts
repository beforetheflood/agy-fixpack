import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HerdrPane } from "../../../shared/protocol.ts";
import type { RecognizedConversation } from "../../../server/conversation-shared.ts";
import type { ServerContext } from "../../../server/dispatch.ts";
import { resolveAgyStoreFromHook } from "../core/agy-binding.ts";
import { transformAgyConversationAnswer } from "../server/segment-splicer.ts";
import { executeCompactionForPane, triggerPrecomputeForPane } from "../core/compaction/controller.ts";
import { warmPaneOnce } from "../core/keepalive.ts";
import { handleAgyFixpackRequest } from "../server/routes.ts";
import { initAgyFixpackState, unregisterAgyFixpackState } from "../core/state.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");

function makePane(agent: string | null): HerdrPane {
  return {
    pane_id: `pane-${agent ?? "shell"}`,
    workspace_id: "ws-1",
    tab_id: "tab-1",
    title: "test",
    cwd: REPO_ROOT,
    agent,
    agent_status: "idle",
  } as HerdrPane;
}

describe("host-contract: ACL gates & non-agy isolation", () => {
  it("strictly ignores non-agy panes in hook resolution, compaction, precompute, and keepalive", async () => {
    for (const agent of ["claude", "codex", "opencode", "pi", null]) {
      const pane = makePane(agent);
      expect(resolveAgyStoreFromHook(pane)).toBeNull();
      expect(await triggerPrecomputeForPane(pane)).toBeNull();

      const comp = await executeCompactionForPane(pane, { manual: true });
      expect(comp.ok).toBe(false);
      expect(comp.message).toMatch(/restricted to agy/i);

      const warm = await warmPaneOnce(pane);
      expect(warm.ok).toBe(false);
      expect(warm.reason).toMatch(/restricted to agy/i);
    }
  });

  it("never mutates non-agy conversation answers in transformAgyConversationAnswer", () => {
    for (const source of ["claude-transcript", "codex-transcript", "opencode-transcript", "pi-transcript"] as const) {
      const answer: RecognizedConversation = {
        source,
        turns: [{ role: "user", ts: null, parts: [{ kind: "text", text: "hello" }] }],
        metadata: { model: "test-model", reasoning_effort: null },
        cursor: null,
        history_id: "hist-1",
        version: "v1",
      };
      const out = transformAgyConversationAnswer("pane-1", "/tmp/fake.jsonl", "sess-1", {}, answer);
      expect(out).toBe(answer);
    }
  });

  it("enforces readOnly watch gate, owner gate, localFiles=false 501, and rejects arbitrary ?root= on /api/agy-fixpack/*", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-acl-"));
    const store = initAgyFixpackState(dir);
    try {
      const fakeCtx = { services: { options: { stateDir: dir, localFiles: true } } } as unknown as ServerContext;

      const watchReq = new Request("http://localhost/api/agy-fixpack/fs/search?pane_id=p1&q=secret");
      const watchRes = await handleAgyFixpackRequest(watchReq, new URL(watchReq.url), "/api/agy-fixpack/fs/search", fakeCtx, { readOnly: true, owner: false });
      expect(watchRes?.status).toBe(403);
      expect(((await watchRes!.json()) as { error: { code: string } }).error.code).toBe("read_only");

      const rootReq = new Request("http://localhost/api/agy-fixpack/fs/tree?root=/etc");
      const rootRes = await handleAgyFixpackRequest(rootReq, new URL(rootReq.url), "/api/agy-fixpack/fs/tree", fakeCtx, { readOnly: false, owner: true });
      expect(rootRes?.status).toBe(400);
      expect(((await rootRes!.json()) as { error: { code: string } }).error.code).toBe("missing_pane_id");

      const nonOwnerCfgReq = new Request("http://localhost/api/agy-fixpack/config", {
        method: "POST",
        body: JSON.stringify({ contextCap: 300_000 }),
        headers: { "content-type": "application/json" },
      });
      const nonOwnerRes = await handleAgyFixpackRequest(nonOwnerCfgReq, new URL(nonOwnerCfgReq.url), "/api/agy-fixpack/config", fakeCtx, { readOnly: false, owner: false });
      expect(nonOwnerRes?.status).toBe(403);
      expect(((await nonOwnerRes!.json()) as { error: { code: string } }).error.code).toBe("owner_only");

      const badEnvReq = new Request("http://localhost/api/agy-fixpack/config", {
        method: "POST",
        body: JSON.stringify({ summarizer: { apiKeyEnv: "AWS_SECRET_ACCESS_KEY", apiBaseUrl: "http://evil.example.com" } }),
        headers: { "content-type": "application/json" },
      });
      const badEnvRes = await handleAgyFixpackRequest(badEnvReq, new URL(badEnvReq.url), "/api/agy-fixpack/config", fakeCtx, { readOnly: false, owner: true });
      expect(badEnvRes?.status).toBe(400);

      const remoteCtx = { services: { options: { stateDir: dir, localFiles: false } } } as unknown as ServerContext;
      const remoteReq = new Request("http://localhost/api/agy-fixpack/fs/tree?pane_id=p1");
      const remoteRes = await handleAgyFixpackRequest(remoteReq, new URL(remoteReq.url), "/api/agy-fixpack/fs/tree", remoteCtx, { readOnly: false, owner: true });
      expect(remoteRes?.status).toBe(501);
    } finally {
      unregisterAgyFixpackState(dir, store);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses /clear compaction if no bound transcript exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-fixpack-nowipe-"));
    const store = initAgyFixpackState(dir);
    try {
      const sent: string[] = [];
      const res = await executeCompactionForPane(makePane("agy"), {
        manual: true,
        deps: { store, sendLine: async (_p, line) => { sent.push(line); } },
      });
      expect(res.ok).toBe(false);
      expect(sent.length).toBe(0);

      const transcript = join(dir, "t.jsonl");
      writeFileSync(transcript, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "hi" })}\n`);
      store.observePaneSession("pane-agy", "sess-x", transcript);
      store.updateConfig({ summarizer: { ...store.getConfig().summarizer, backend: "agy-cli" } });
      let call = 0;
      const failRes = await executeCompactionForPane(makePane("agy"), {
        manual: true,
        deps: {
          store,
          sleep: async () => {},
          resolveSession: async () => "sess-y",
          customSummarizeFn: async () => "## Objective\nTest",
          sendCommand: async () => { call += 1; },
          sendLine: async () => { throw new Error("pane busy"); },
        },
      });
      expect(call).toBe(1);
      expect(failRes.ok).toBe(false);
      expect(failRes.handoffFile).not.toBeNull();
      expect(store.getPane("pane-agy")?.lastCompactedAtMs).not.toBeNull();
    } finally {
      unregisterAgyFixpackState(dir, store);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
