import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { detectCliLang, tr, type CliLang } from "./i18n.ts";
import { defaultAgyFixpackStateDir, resolveAgyFixpackPluginDir } from "../core/state.ts";
import { isKeepaliveStepText, parseAgyTranscriptSteps, type AgyTranscriptStep } from "../core/compaction/extractor.ts";
import type { PaneSegment } from "../shared/types.ts";

// Compaction sends `/clear`, which also clears agy's on-screen conversation. `agy-fixpack history` lists the
// conversations a pane went through and prints an earlier one, so nothing before a compaction is lost to the user.

interface PersistedPane {
  generation?: number;
  sessionId?: string | null;
  segments?: PaneSegment[];
}

function argValue(args: readonly string[], flag: string): string | null {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1]! : null;
}

function readPanes(stateDir: string): Record<string, PersistedPane> {
  const file = join(resolveAgyFixpackPluginDir(stateDir), "state.json");
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { panes?: Record<string, PersistedPane> };
    return raw.panes && typeof raw.panes === "object" ? raw.panes : {};
  } catch {
    return {};
  }
}

function stripUserEnvelope(text: string): string {
  const m = /^<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>\s*$/.exec(text.trim());
  return (m ? m[1]! : text).trim();
}

/** The readable conversation of one transcript: user prompts, model replies and tool names, without fixpack turns. */
export function renderConversation(steps: readonly AgyTranscriptStep[], lang: CliLang): string {
  const out: string[] = [];
  let skipReply = false;
  for (const s of steps) {
    if (s.type === "USER_INPUT") {
      if (isKeepaliveStepText(s.content)) {
        skipReply = true;
        continue;
      }
      skipReply = false;
      out.push(`\n> ${stripUserEnvelope(s.content).replace(/\n/g, "\n  ")}`);
      continue;
    }
    if (s.type !== "PLANNER_RESPONSE" || skipReply) continue;
    const text = s.content.trim();
    if (text) out.push(text);
    for (const call of s.toolCalls) out.push(`  [${tr(lang, "tool", "工具")}] ${call.name}`);
  }
  return out.join("\n").trim();
}

export async function runHistoryCli(args: readonly string[] = []): Promise<number> {
  const lang = detectCliLang(args);
  const stateDir = argValue(args, "--state-dir") ?? process.env["AGY_FIXPACK_STATE_DIR"] ?? defaultAgyFixpackStateDir();
  const show = argValue(args, "--show");
  const positional = args.filter((a, i) => !a.startsWith("-") && !["--state-dir", "--show", "--lang"].includes(args[i - 1] ?? ""));
  const paneId = positional[0] ?? process.env["HC_TERMINAL_ID"] ?? process.env["HERDR_PANE_ID"] ?? null;
  const panes = readPanes(stateDir);

  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      tr(
        lang,
        "Usage: agy-fixpack history [<pane>] [--show <generation>]\n" +
          "  Lists the conversations a herdr pane went through (one per compaction) and prints an earlier one.\n" +
          "  Inside a herdr pane <pane> defaults to the current pane.",
        "用法: agy-fixpack history [<窗格>] [--show <代数>]\n" +
          "  列出一个 herdr 窗格经历过的各段会话（每压缩一次多一段），并可打印其中一段。\n" +
          "  在 herdr 窗格里运行时，<窗格> 默认是当前窗格。",
      ),
    );
    return 0;
  }

  if (!paneId) {
    const ids = Object.keys(panes);
    if (ids.length === 0) {
      console.log(tr(lang, "No managed panes recorded yet.", "还没有记录到受管理的窗格。"));
      return 0;
    }
    for (const id of ids) {
      const segs = panes[id]?.segments ?? [];
      console.log(`${id}  ${tr(lang, "conversations", "会话段数")}: ${segs.length}`);
    }
    console.log(tr(lang, "\nRun `agy-fixpack history <pane>` for details.", "\n运行 `agy-fixpack history <窗格>` 查看详情。"));
    return 0;
  }

  const segs = panes[paneId]?.segments ?? [];
  if (segs.length === 0) {
    console.error(tr(lang, `No recorded conversations for pane ${paneId}.`, `窗格 ${paneId} 没有记录到会话。`));
    return 1;
  }

  if (show !== null) {
    const gen = Number(show);
    const seg = segs.find((s) => s.generation === gen);
    if (!seg) {
      console.error(tr(lang, `Pane ${paneId} has no generation ${show}.`, `窗格 ${paneId} 没有第 ${show} 代。`));
      return 1;
    }
    if (!existsSync(seg.transcriptPath)) {
      console.error(tr(lang, `Transcript not found: ${seg.transcriptPath}`, `找不到会话记录: ${seg.transcriptPath}`));
      return 1;
    }
    const steps = parseAgyTranscriptSteps(readFileSync(seg.transcriptPath, "utf8"));
    console.log(`# ${paneId} Gen #${seg.generation}  ${seg.sessionId}\n`);
    console.log(renderConversation(steps, lang) || tr(lang, "(empty)", "（空）"));
    return 0;
  }

  console.log(tr(lang, `Pane ${paneId}:`, `窗格 ${paneId}:`));
  for (const s of segs) {
    const ended = s.endedAt ? s.endedAt : tr(lang, "current", "当前");
    console.log(`  Gen #${s.generation}  ${s.sessionId}  ${s.startedAt} → ${ended}`);
    console.log(`           ${s.transcriptPath}`);
  }
  console.log(
    tr(
      lang,
      "\nPrint one with `agy-fixpack history " + paneId + " --show <generation>`.",
      "\n用 `agy-fixpack history " + paneId + " --show <代数>` 打印某一段。",
    ),
  );
  return 0;
}
