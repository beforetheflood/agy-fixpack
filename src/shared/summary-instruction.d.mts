export declare const SUMMARY_SECTIONS: string;
export declare function buildInSessionSummaryInstruction(p: {
  mode: "interactive" | "headless";
  markerPrefix: string;
  tag: string;
  summaryFile: string;
}): string;
