import { useCallback, useMemo, useRef, useState } from "react";
import type { RunAssistant, RunDialogShown } from "../surfaces/run-start/run-assistant-model.js";
import { assistantOpen, focusAssistantPanel, useAssistantOpen } from "../surfaces/shell/assistant-launcher-model.js";

function focusAssistant(): void {
  const panel = document.getElementById("hub-shell-assistant");
  if (panel !== null) focusAssistantPanel(panel);
}

export function useRunAside(runOpen: boolean, activeWorkflowId: string) {
  const assistantShown = useAssistantOpen();
  const [active, setActive] = useState(false);
  const [shown, report] = useState<RunDialogShown>("none");
  const [checks, setChecks] = useState(false);
  const [askedFrom, setAskedFrom] = useState<string>();
  const returningRef = useRef(false);
  if (active && !(runOpen && assistantShown)) {
    if (runOpen) returningRef.current = true;
    setActive(false);
    setChecks(false);
  }
  if (!runOpen) {
    returningRef.current = false;
    if (askedFrom !== undefined) setAskedFrom(undefined);
    if (checks) setChecks(false);
  }
  const returning = useCallback(() => {
    if (!returningRef.current) return false;
    returningRef.current = false;
    return true;
  }, []);
  const ask = useCallback(() => {
    if (shown === "none") return;
    setAskedFrom(current => current ?? activeWorkflowId);
    setChecks(shown === "checks");
    returningRef.current = false;
    setActive(true);
    assistantOpen.set(true);
  }, [activeWorkflowId, shown]);
  const resume = useCallback(() => {
    returningRef.current = true;
    setActive(false);
    setChecks(false);
    assistantOpen.set(false);
  }, []);
  const assistant = useMemo<RunAssistant>(() => ({
    ask, focus: active ? focusAssistant : undefined, returning, report,
  }), [ask, active, returning]);
  return { active, drawn: shown !== "none", checks, ask, resume, assistant, panelWorkflowId: askedFrom ?? activeWorkflowId };
}
