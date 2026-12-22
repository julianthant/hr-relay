import { createContext, useLayoutEffect } from "react";

export type RunDialogShown = "none" | "drawn" | "checks";

export type RunAssistant = Readonly<{
  ask: () => void;
  focus: (() => void) | undefined;
  returning: () => boolean;
  report: (shown: RunDialogShown) => void;
}>;

export const RunAssistantContext = createContext<RunAssistant | undefined>(undefined);

export function useRunDialogReport(assistant: RunAssistant | undefined, drawn: boolean, checks: boolean): void {
  const report = assistant?.report;
  const shown = !drawn ? "none" : checks ? "checks" : "drawn";
  useLayoutEffect(() => { report?.(shown); }, [report, shown]);
  useLayoutEffect(() => () => report?.("none"), [report]);
}
