import type { HerdrPane as ProtocolHerdrPane } from "../../../shared/protocol.ts";
import { agentPrompt, HerdrError, paneSendKeys, paneSendText, sessionSnapshot } from "../../../server/herdr/client.ts";
import { resolveAgyStore } from "../../../server/agy-store.ts";
import { createHerdrBridge, type HerdrBridge } from "../core/herdr-bridge.ts";
import { initAgyFixpackState, unregisterAgyFixpackState } from "../core/state.ts";
import { tickAgyCompactionMonitor } from "../core/compaction/controller.ts";
import { tickAgyKeepaliveMonitor } from "../core/keepalive.ts";
import { tickAgySafetyMonitor } from "../core/safety-monitor.ts";
import { getEffectiveSelections } from "../cli/installer.ts";

export interface StartAgyFixpackOptions {
  stateDir: string;
  intervalMs?: number;
  localFiles?: boolean;
}

export function createOvisHerdrBridge(): HerdrBridge {
  return createHerdrBridge({
    mode: "herdr-socket",
    socketBridge: {
      mode: "herdr-socket",
      async listPanes() {
        return (await sessionSnapshot()).panes;
      },
      async sendPrompt(paneId: string, text: string) {
        await agentPrompt(paneId, text.replace(/[\r\n]+/g, " ").trim());
      },
      async sendCommand(paneId: string, command: string) {
        const sanitized = command.replace(/[\r\n]+/g, " ").trim();
        try {
          await agentPrompt(paneId, sanitized);
        } catch (err) {
          const code = err instanceof HerdrError ? err.code : "";
          const msg = err instanceof Error ? err.message : String(err);
          if (
            code === "agent_blocked" ||
            code === "agent_busy" ||
            code === "pane_busy" ||
            /blocked|permission|busy/i.test(msg)
          ) {
            throw err;
          }
          await paneSendText(paneId, sanitized);
          await Bun.sleep(200);
          await paneSendKeys(paneId, ["Enter"]);
        }
      },
    },
  });
}

/**
 * Background monitor entrypoint mounted in Ovis `server/index.ts` (Tier 3).
 * Strictly iterates ONLY `pane.agent === "agy"` panes; returns a `stop()` cleanup function.
 */
export function startAgyFixpackPlugin(options: StartAgyFixpackOptions): () => void {
  const store = initAgyFixpackState(options.stateDir);
  if (options.localFiles === false) {
    return () => {
      store.save();
      unregisterAgyFixpackState(options.stateDir, store);
    };
  }

  const bridge = createOvisHerdrBridge();
  const intervalMs = options.intervalMs ?? 15_000;
  let running = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      const allPanes = await bridge.listPanes().catch(() => null);
      if (!allPanes || stopped) return;

      store.pruneClosedPanes(new Set(allPanes.map((p) => p.pane_id)));

      const agyPanes = allPanes.filter((pane) => pane.agent === "agy");

      for (const pane of agyPanes) {
        if (stopped) return;
        const resolved = await resolveAgyStore(pane as ProtocolHerdrPane).catch(() => null);
        if (stopped) return;
        if (resolved) {
          store.observePaneSession(pane.pane_id, resolved.session, resolved.path, pane.foreground_cwd ?? pane.cwd);
        }
      }

      if (stopped) return;
      if (agyPanes.length > 0) {
        await tickAgyCompactionMonitor(agyPanes, {
          store,
          bridge,
          resolveStore: (p) => resolveAgyStore(p as ProtocolHerdrPane),
        });
        if (stopped) return;
        await tickAgyKeepaliveMonitor(agyPanes, { store, bridge });
        if (stopped) return;
      }

      const selections = getEffectiveSelections(options.stateDir);
      if (selections.moduleE.safetyMonitor) {
        tickAgySafetyMonitor(agyPanes, store);
      }
    } catch {
      // Never destabilize host Ovis server
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
    store.save();
    unregisterAgyFixpackState(options.stateDir, store);
  };
}
