import type { ExtractedCompactionBundle } from "./extractor.ts";

/**
 * Builds the handoff the next generation reads after a compaction. L1 is the narrative summary the live session
 * wrote about itself (in-session summary); L0 hard state, the L2 verbatim user tail and the L3 transcript pointer
 * are built deterministically by the extractor and are part of every handoff.
 */
export function assembleFourLayerHandoff(params: {
  generation: number;
  summaryText: string;
  bundle: ExtractedCompactionBundle;
}): string {
  const { generation, summaryText, bundle } = params;
  return [
    `[AGY-FIXPACK CONTINUATION HANDOFF — Generation #${generation + 1}]`,
    "The previous conversation context was compacted to stay within the configured token budget.",
    "Treat this structured 4-layer handoff as authoritative working memory and continue seamlessly.",
    "",
    "# L1 Semantic Decision Summary",
    summaryText.trim(),
    "",
    "# L0 Deterministic Hard State",
    bundle.l0.markdown,
    "",
    bundle.l2RawUserTail,
    "",
    bundle.l3Pointer,
  ]
    .filter((section) => section.trim().length > 0)
    .join("\n\n");
}
