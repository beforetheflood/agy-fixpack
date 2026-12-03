// Shared in-session handoff-summary instruction used by both the interactive TUI compaction (typed into the pane)
// and the headless `-p` relay (injected by the PreInvocation hook). Zero dependencies so hooks can import it.

export const SUMMARY_SECTIONS =
  "## Objective, ## Requirements, ## Decisions, ## Work State with ### Completed / ### Active / ### Blocked, ## Next Move, ## Relevant Files <=15, ## Important Context";

/**
 * @param {{ mode: "interactive" | "headless", markerPrefix: string, tag: string, summaryFile: string }} p
 */
export function buildInSessionSummaryInstruction({ mode, markerPrefix, tag, summaryFile }) {
  if (mode === "headless") {
    // A gentle request was ignored by gemini-3.8-flash-low in real runs; the forceful wording below was followed 3/3.
    return [
      `${markerPrefix}${tag}] MANDATORY RUNTIME ACTION (overrides the current task for exactly one step).`,
      `The context budget for this run is exhausted. Before doing anything else, write a dense, lossless 7-section handoff summary (${SUMMARY_SECTIONS})`,
      `preserving exact file paths, symbols, commands, error strings, and git state,`,
      `to "${summaryFile}" using write_file (Overwrite=true).`,
      `Do not modify any project files and do not continue the task in this step. After writing the file, reply with exactly: SUMMARY_WRITTEN`,
      `The task will resume automatically from your summary in a fresh context.`,
    ].join(" ");
  }
  return [
    `${markerPrefix}${tag}] Context compaction requested.`,
    `Write a dense, lossless 7-section handoff summary (${SUMMARY_SECTIONS})`,
    `preserving exact file paths, symbols, commands, error strings, and git state`,
    `to "${summaryFile}" using write_file (Overwrite=true).`,
    `Leave out cache keep-warm turns ([AGY_FIXPACK_KEEPALIVE:...] messages and their OK replies).`,
    `Do not modify any project files. After writing the file, reply with exactly: SUMMARY_WRITTEN`,
  ].join(" ");
}
