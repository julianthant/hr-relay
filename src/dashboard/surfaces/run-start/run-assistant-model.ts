import { createContext, useCallback } from "react";

export type RunDialogShown = "none" | "drawn" | "checks";

export type RunAssistant = Readonly<{
  ask: () => void;
  focus: (() => void) | undefined;
  returning: () => boolean;
  report: (shown: RunDialogShown) => void;
}>;

export const RunAssistantContext = createContext<RunAssistant | undefined>(undefined);

export function useRunDialogReportRef(assistant: RunAssistant | undefined, drawn: boolean, checks: boolean) {
  const report = assistant?.report;
  const shown = !drawn ? "none" : checks ? "checks" : "drawn";
  return useCallback((node: HTMLDivElement | null) => {
    report?.(node === null ? "none" : shown);
  }, [report, shown]);
}
