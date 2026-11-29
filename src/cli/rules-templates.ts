import { createHash } from "node:crypto";
import type { ModuleSelections } from "../shared/types.ts";

export const FENCE_START = "<!-- AGY-FIXPACK:BEGIN -->";
export const FENCE_END = "<!-- AGY-FIXPACK:END -->";

const LEGACY_FENCE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["<!-- agy-next:rules:start -->", "<!-- agy-next:rules:end -->"],
  ["<!-- AGY-NEXT:BEGIN -->", "<!-- AGY-NEXT:END -->"],
];

const FAST_IO_RULE = `### Fast I/O & Signal-to-Noise Discipline
- Locate symbols first, then batch-read 150-200 lines in parallel instead of tiny sequential slices.
- For files <= 300 lines, read the entire file in one call; never re-read unchanged files already in context.
- Prefer \`edit_file\` and batch adjacent edits in one file.
- Chain dependent verification/build/test commands in a single shell invocation rather than piecemeal calls.
- Skip unsolicited plan/summary docs on small tasks; lead final answers with the direct conclusion and keep prose concise (target <= 1,500 chars unless tables are requested).
- When context >150k tokens, delegate multimodal image/screenshot inspection to text-returning subagents (avoids 3-7x TTFT cliff & cache bust).`;

const UNATTENDED_DISCIPLINE_RULE = `### Unattended Engineering Discipline
- Always run the relevant typecheck, build, or unit tests after modifying code and verify the actual output before reporting completion.
- If the same error or test fails 3 consecutive times, stop editing immediately: switch to read-only root-cause diagnosis before touching code again.
- Never claim work is done based on assumptions; cite observed command output.`;

const SUBAGENT_ISOLATION_RULE = `### Subagent Context Isolation
- Delegate broad multi-file exploration and changes exceeding ~50 lines to focused subagents when available.
- Prefer built-in \`research\`/\`self\` over custom agents to avoid \`agy 1.5.17+\` #1890 4x quota multiplier.
- Yield your turn with zero tool calls after \`invoke_subagent\` (never poll with \`manage_subagents(list)\`).
- Require subagents to return structured summaries (exact file paths, symbols, commands, and blockers) instead of raw dumps so the main context stays lean.`;

const NARRATE_PROGRESS_RULE = `### Progress Narration
- Before complex multi-step work, state a 1-sentence plan; at each phase shift (investigate -> edit -> verify) or after 3-4 consecutive tool calls, emit 1 concise line covering what finished and what comes next (no verbose filler).
- Pair progress updates with Antigravity's native checklist/focus tools (\`update_steps\` / \`update_focus\`) to keep live phase status current.`;

export function renderManagedRulesContent(selections: ModuleSelections["moduleC"]): string {
  const blocks: string[] = [];
  if (selections.fastIo) blocks.push(FAST_IO_RULE);
  if (selections.unattendedDiscipline) blocks.push(UNATTENDED_DISCIPLINE_RULE);
  if (selections.subagentIsolation) blocks.push(SUBAGENT_ISOLATION_RULE);
  if (selections.narrateProgress !== false) blocks.push(NARRATE_PROGRESS_RULE);

  if (blocks.length === 0) return "";

  return [
    "# agy-fixpack Managed Rules (Antigravity Only)",
    "",
    ...blocks.flatMap((b) => [b, ""]),
  ]
    .join("\n")
    .trimEnd() + "\n";
}

export function checksumText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function removeSpecificFence(existingContent: string, startMarker: string, endMarker: string): string {
  const eol = detectEol(existingContent);
  const startIdx = existingContent.indexOf(startMarker);
  if (startIdx < 0) return existingContent;
  const endIdx = existingContent.indexOf(endMarker, startIdx + startMarker.length);
  if (endIdx < 0) {
    throw new Error(`Malformed managed rules fence: found ${startMarker} without matching ${endMarker}.`);
  }
  const before = existingContent.slice(0, startIdx).replace(/(?:\r?\n)+$/, "");
  const after = existingContent.slice(endIdx + endMarker.length).replace(/^(?:\r?\n)+/, "");
  if (!before && !after) return "";
  if (!before) return `${after}${eol}`;
  if (!after) return `${before}${eol}`;
  return `${before}${eol}${eol}${after}`;
}

export function stripLegacyFencedBlocks(existingContent: string): string {
  let out = existingContent;
  for (const [startMarker, endMarker] of LEGACY_FENCE_PAIRS) {
    if (out.includes(startMarker) && out.includes(endMarker)) {
      out = removeSpecificFence(out, startMarker, endMarker);
    }
  }
  return out;
}

/**
 * Merges managed rules into an existing markdown file (such as `AGENTS.md`) using strict
 * `<!-- AGY-FIXPACK:BEGIN --> ... <!-- AGY-FIXPACK:END -->` fences, preserving CRLF/LF
 * line endings and all surrounding user prose verbatim. Also removes legacy `agy-next` fences.
 * Refuses to duplicate a malformed/unclosed fence.
 */
export function upsertFencedBlock(existingContent: string, managedBody: string): string {
  const cleanedLegacy = stripLegacyFencedBlocks(existingContent);
  const eol = detectEol(cleanedLegacy || existingContent);
  const startIdx = cleanedLegacy.indexOf(FENCE_START);
  if (startIdx >= 0) {
    const endIdx = cleanedLegacy.indexOf(FENCE_END, startIdx + FENCE_START.length);
    if (endIdx < 0) {
      throw new Error(`Malformed managed rules fence: found ${FENCE_START} without matching ${FENCE_END}.`);
    }
    if (!managedBody.trim()) {
      return removeFencedBlock(cleanedLegacy);
    }
    const normalizedBody = managedBody.trimEnd().replace(/\r?\n/g, eol);
    const replacement = `${FENCE_START}${eol}${normalizedBody}${eol}${FENCE_END}`;
    return cleanedLegacy.slice(0, startIdx) + replacement + cleanedLegacy.slice(endIdx + FENCE_END.length);
  }

  if (!managedBody.trim()) return cleanedLegacy;
  const normalizedBody = managedBody.trimEnd().replace(/\r?\n/g, eol);
  const fenced = `${FENCE_START}${eol}${normalizedBody}${eol}${FENCE_END}${eol}`;
  if (!cleanedLegacy.trim()) return fenced;
  const trimmedEnd = cleanedLegacy.replace(/(?:\r?\n)+$/, "");
  return `${trimmedEnd}${eol}${eol}${fenced}`;
}

export function removeFencedBlock(existingContent: string): string {
  const withoutLegacy = stripLegacyFencedBlocks(existingContent);
  return removeSpecificFence(withoutLegacy, FENCE_START, FENCE_END);
}
