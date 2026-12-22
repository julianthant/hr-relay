import { useCallback, useMemo, useRef, useState } from "react";
import type { RunAssistant } from "../surfaces/run-start/run-assistant-model.js";
import { assistantOpen, focusAssistantPanel, useAssistantOpen } from "../surfaces/shell/assistant-launcher-model.js";

function focusAssistant(): void {
  const panel = document.getElementById("hub-shell-assistant");
  if (panel !== null) focusAssistantPanel(panel);
}

export function useRunAside(runOpen: boolean, activeWorkflowId: string) {
  const assistantShown = useAssistantOpen();
  const [active, setActive] = useState(false);
  const [checks, setChecks] = useState(false);
  const [askedFrom, setAskedFrom] = useState<string>();
  const checksRef = useRef(false);
  const returningRef = useRef(false);
  if (active && !(runOpen && assistantShown)) {
    if (runOpen) returningRef.current = true;
    setActive(false);
    setChecks(false);
  }
  if (!runOpen) {
    checksRef.current = false;
    returningRef.current = false;
    if (askedFrom !== undefined) setAskedFrom(undefined);
    if (checks) setChecks(false);
  }
  const reportChecks = useCallback((visible: boolean) => { checksRef.current = visible; }, []);
  const returning = useCallback(() => {
    if (!returningRef.current) return false;
    returningRef.current = false;
    return true;
  }, []);
  const ask = useCallback(() => {
    setAskedFrom(current => current ?? activeWorkflowId);
    setChecks(checksRef.current);
    returningRef.current = false;
    setActive(true);
    assistantOpen.set(true);
  }, [activeWorkflowId]);
  const resume = useCallback(() => {
    returningRef.current = true;
    setActive(false);
    setChecks(false);
    assistantOpen.set(false);
  }, []);
  const assistant = useMemo<RunAssistant>(() => ({
    ask, focus: active ? focusAssistant : undefined, returning, reportChecks,
  }), [ask, active, returning, reportChecks]);
  return { active, checks, ask, resume, assistant, panelWorkflowId: askedFrom ?? activeWorkflowId };
}
