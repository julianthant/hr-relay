import { useEffect, useRef } from "react";
import { SquareTerminal } from "lucide-react";
import { IconButton, Tooltip } from "../../ds/ui.js";
import { AddWorkers } from "./add-workers.js";
import { SESSIONS_CONSOLE_ID, useSessionsState } from "./sessions-context.js";
import type { SessionsViewState } from "./sessions-view-model.js";
import "./sessions.css";

export function ConsoleToggle({ data, open, onOpenChange }: { data: SessionsViewState; open: boolean; onOpenChange: (open: boolean) => void }) {
  const workers = data.state === "ready" ? data.workers : [];
  const dot = workers.some(worker => worker.state === "running") ? "running" : workers.some(worker => worker.state === "idle") ? "idle" : undefined;
  const focusOnOpen = useRef(false);
  useEffect(() => {
    if (!open || !focusOnOpen.current) return;
    focusOnOpen.current = false;
    document.getElementById(SESSIONS_CONSOLE_ID)?.focus({ preventScroll: true });
  }, [open]);
  return <Tooltip side="right" content="Sessions console">
    <span className="relative inline-flex">
      <IconButton variant="ghost" size="sm" label="Sessions console" title="" aria-expanded={open} aria-controls={SESSIONS_CONSOLE_ID} onClick={() => { focusOnOpen.current = !open; onOpenChange(!open); }} icon={<SquareTerminal aria-hidden className="size-4" />} />
      {dot !== undefined && <span aria-hidden data-sessions-dot={dot} className="session-rail-dot" />}
    </span>
  </Tooltip>;
}

export function SessionRailControls({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { data, addable, commands } = useSessionsState();
  return <>
    <ConsoleToggle data={data} open={open} onOpenChange={onOpenChange} />
    <AddWorkers data={data} workflows={addable} operations={commands.operations} onAdd={commands.add} onAdded={() => onOpenChange(true)} />
  </>;
}
