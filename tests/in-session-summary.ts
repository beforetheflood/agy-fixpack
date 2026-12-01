// Test helper: plays the live agy session answering the in-session summary request that compaction types into the
// pane (it writes the summary file named in the request, as the real model does with write_file).
import { writeFileSync } from "node:fs";
import { isCompactSummarizeMarkerText } from "../src/shared/types.ts";

export const TEST_SUMMARY =
  "## Objective\nBuild the parser\n\n## Next Move\n- Continue with the parser tests in src/parser.ts and keep the exact paths.";

/** Path named in an in-session summary request line, or null when the line is not such a request. */
export function summaryRequestTarget(line: string): string | null {
  if (!isCompactSummarizeMarkerText(line)) return null;
  return /to "([^"]+)" using write_file/.exec(line)?.[1] ?? null;
}

/**
 * Wraps a `sendLine` test double: summary requests are answered by writing `summary` into the requested file
 * (and not forwarded); every other line goes to `inner`.
 */
export function answeringSummaryRequests(
  inner: (paneId: string, line: string) => Promise<void> = async () => {},
  summary: string = TEST_SUMMARY,
): (paneId: string, line: string) => Promise<void> {
  return async (paneId, line) => {
    const target = summaryRequestTarget(line);
    if (target) {
      writeFileSync(target, summary, "utf8");
      return;
    }
    await inner(paneId, line);
  };
}

/** A clock that advances on every read, so summary-wait loops with a no-op `sleep` end quickly. */
export function steppingClock(startMs = 1_000_000, stepMs = 1_000): () => number {
  let t = startMs;
  return () => (t += stepMs);
}
