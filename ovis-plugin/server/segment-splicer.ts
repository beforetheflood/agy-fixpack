import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { ConversationTurn } from "../../../shared/protocol.ts";
import { answerVersion, type ConversationPage, type RecognizedConversation } from "../../../server/conversation-shared.ts";
import { parseAgyTranscript } from "../../../server/agy.ts";
import { isCompactSummarizeMarkerText, isKeepaliveMarkerText } from "../shared/types.ts";
import { getAgyFixpackState, type AgyFixpackState } from "../core/state.ts";
import { readTranscriptTelemetry } from "../core/compaction/extractor.ts";

const MAX_ARCHIVED_CACHE = 32;
const archivedTurnsCache = new Map<string, { sig: string; turns: ConversationTurn[] }>();

function turnText(turn: ConversationTurn): string {
  return turn.parts
    .filter((p): p is Extract<(typeof turn.parts)[number], { kind: "text" }> => p.kind === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

export function isKeepaliveUserTurn(turn: ConversationTurn): boolean {
  if (turn.role !== "user") return false;
  return isKeepaliveMarkerText(turnText(turn));
}

export function isCompactSummarizeUserTurn(turn: ConversationTurn): boolean {
  if (turn.role !== "user") return false;
  return isCompactSummarizeMarkerText(turnText(turn));
}

function isKeepaliveAckTurn(turn: ConversationTurn): boolean {
  if (turn.role !== "assistant") return false;
  if (!turn.parts.every((p) => p.kind === "text" || p.kind === "thinking")) return false;
  const text = turnText(turn).replace(/[`*_~]/g, "").trim();
  return text.length === 0 || /^ok[.!]?$/i.test(text) || /^pong[.!]?$/i.test(text);
}

/**
 * Strips invisible keepalive ping turns (`[AGY_FIXPACK_KEEPALIVE:...]` / legacy `[AGY_NEXT_KEEPALIVE:...]`)
 * + immediate `OK` reply, and internal Scheme-1 summary turns (`[AGY_FIXPACK_COMPACT_SUMMARIZE:...]`)
 * + all contiguous assistant turns following them until the next user turn, so synthetic turns produce zero UI clutter.
 */
export function filterKeepaliveTurns(turns: readonly ConversationTurn[]): ConversationTurn[] {
  const result: ConversationTurn[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    if (isCompactSummarizeUserTurn(turn)) {
      while (i + 1 < turns.length && turns[i + 1]!.role === "assistant") {
        i += 1;
      }
      continue;
    }
    if (isKeepaliveUserTurn(turn)) {
      const next = turns[i + 1];
      if (next && isKeepaliveAckTurn(next)) {
        i += 1;
      }
      continue;
    }
    result.push(turn);
  }
  return result;
}

function sanitizeArchivedJsonl(raw: string): string {
  const validLines: Array<{ idx: number; line: string }> = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { step_index?: unknown; type?: unknown };
      if (!Number.isSafeInteger(parsed.step_index) || (parsed.step_index as number) < 0 || typeof parsed.type !== "string") {
        continue;
      }
      const idx = parsed.step_index as number;
      while (validLines.length > 0 && validLines[validLines.length - 1]!.idx >= idx) {
        validLines.pop();
      }
      validLines.push({ idx, line: trimmed });
    } catch {
      continue;
    }
  }
  return validLines.map((v) => v.line).join("\n");
}

function stripUnresolvableOutputRefs(turns: ConversationTurn[]): ConversationTurn[] {
  return turns.map((turn) => ({
    ...turn,
    parts: turn.parts.map((part) => {
      if (part.kind !== "tool" || part.output_ref === undefined) return part;
      const { output_ref: _removed, ...rest } = part;
      return rest;
    }),
  }));
}

function loadArchivedSegmentTurns(transcriptPath: string): ConversationTurn[] {
  if (!existsSync(transcriptPath)) return [];
  try {
    const st = statSync(transcriptPath);
    const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    const cached = archivedTurnsCache.get(transcriptPath);
    if (cached && cached.sig === sig) return cached.turns;

    const raw = readFileSync(transcriptPath, "utf8");
    const cleanJsonl = sanitizeArchivedJsonl(raw);
    const parsed = cleanJsonl ? parseAgyTranscript(cleanJsonl) : [];
    const turns = stripUnresolvableOutputRefs(filterKeepaliveTurns(parsed));

    archivedTurnsCache.delete(transcriptPath);
    archivedTurnsCache.set(transcriptPath, { sig, turns });
    if (archivedTurnsCache.size > MAX_ARCHIVED_CACHE) {
      archivedTurnsCache.delete(archivedTurnsCache.keys().next().value!);
    }
    return turns;
  } catch {
    return [];
  }
}

/**
 * Thin host hook called from `server/conversation.ts` ONLY when `resolved.source === "agy-transcript"`.
 */
export function transformAgyConversationAnswer(
  paneId: string,
  transcriptPath: string,
  sessionId: string | null,
  page: ConversationPage,
  answer: RecognizedConversation,
  store: AgyFixpackState = getAgyFixpackState(),
): RecognizedConversation {
  if (answer.source !== "agy-transcript") return answer;

  const config = store.getConfig();
  if (sessionId) {
    store.observePaneSession(paneId, sessionId, transcriptPath);
  }

  const telemetry = readTranscriptTelemetry(transcriptPath);
  if (telemetry) {
    store.updateTelemetry(paneId, telemetry);
  }

  const filteredCurrent = filterKeepaliveTurns(answer.turns);

  const rt = store.getPane(paneId);
  let combinedTurns = filteredCurrent;
  let segmentDigest = "none";

  if (rt && rt.segments.length > 1 && answer.cursor === null && page.since === undefined) {
    const earlierSegments = rt.segments.slice(0, -1).slice(-4);
    const stitched: ConversationTurn[] = [];
    const metaHash = createHash("sha256");

    for (const seg of earlierSegments) {
      metaHash.update(`${seg.sessionId}\0${seg.endedAt ?? ""}\0${seg.summaryText ?? ""}\0${seg.tokensBefore ?? ""}\0${seg.tokensAfter ?? ""}\n`);
      const prevTurns = loadArchivedSegmentTurns(seg.transcriptPath);
      if (prevTurns.length > 0) {
        stitched.push(...prevTurns.slice(-16));
      }
      stitched.push({
        role: "assistant",
        ts: seg.endedAt ?? seg.startedAt,
        parts: [
          {
            kind: "compact",
            text:
              seg.summaryText ??
              `Generation #${seg.generation} compacted into Generation #${seg.generation + 1} via agy-fixpack.`,
            ...(seg.tokensBefore !== null ? { tokens_before: seg.tokensBefore } : {}),
            ...(seg.tokensAfter !== null ? { tokens_after: seg.tokensAfter } : {}),
          },
        ],
      });
    }
    if (stitched.length > 0) {
      combinedTurns = [...stitched, ...filteredCurrent];
      segmentDigest = metaHash.digest("base64url").slice(0, 12);
    }
  }

  const used = telemetry?.usedTokens ?? answer.metadata.context?.used ?? 0;
  const window = config.contextCap;
  const nextMetadata = {
    ...answer.metadata,
    context: { used, window },
  };

  return {
    ...answer,
    turns: combinedTurns,
    metadata: nextMetadata,
    version: answerVersion(answer.version, `agy-fixpack:${used}:${window}:${segmentDigest}:${combinedTurns.length}`),
  };
}
