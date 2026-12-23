import { useContext, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { Minus, Plus, UserPlus } from "lucide-react";
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, DialogTrigger, Field, IconButton, Select, Tooltip } from "../../ds/ui.js";
import { useViewState } from "../../app/navigation/view-route-model.js";
import { FirstScreenRevealedContext } from "../../app/startup/first-screen.js";
import { visibleFocusTarget } from "../shell/mac-window-model.js";
import type { SessionsViewState } from "./sessions-view-model.js";
import type { SessionPreviewOperation } from "./session-preview-contract.js";

type WorkflowOption = { id: string; label: string };

const STEP_BUTTON = "grid h-full w-8 place-items-center text-ui-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-ui-info hover:bg-ui-hover disabled:text-ui-muted disabled:hover:bg-transparent";

function addWorkersBlocked(data: SessionsViewState, workflows: readonly WorkflowOption[]): string | undefined {
  if (data.state === "loading") return "Sessions are loading";
  if (data.state === "unavailable") return "Sessions are unavailable";
  if (data.readOnlyReason !== undefined) return data.readOnlyReason;
  if (data.stale) return "Sessions are out of date";
  if (!workflows.length) return "No workflow can start workers";
  return undefined;
}

function workersNow(data: SessionsViewState, id: string): number {
  return data.state === "ready" ? data.workers.filter(worker => worker.workflowId === id).length : 0;
}

function validWorkerCount(count: string): boolean {
  return Number.isSafeInteger(Number(count)) && Number(count) >= 1;
}

function addLabel(count: string): string {
  if (!validWorkerCount(count)) return "Add workers";
  return `Add ${count} ${Number(count) === 1 ? "worker" : "workers"}`;
}

function restoreAddFocus(origin: Element | null, trigger: HTMLButtonElement | null): boolean {
  if (origin === null || trigger === null || trigger.disabled) return false;
  const active = document.activeElement;
  if (active === null || active === document.body || !active.isConnected || active === trigger || origin.contains(active)) visibleFocusTarget(trigger).focus({ preventScroll: true });
  return true;
}

function returnFocus(event: Event, trigger: HTMLButtonElement | null): void {
  if (trigger === null) return;
  const next = visibleFocusTarget(trigger);
  if (next === trigger) return;
  event.preventDefault();
  next.focus({ preventScroll: true });
}

function AddTrigger({ addOff, addLocked, triggerRef }: { addOff: string | undefined; addLocked: boolean; triggerRef: RefObject<HTMLButtonElement | null> }) {
  const icon = <UserPlus aria-hidden className="size-4" />;
  if (addOff === undefined) {
    return <Tooltip side="right" content="Add workers"><DialogTrigger asChild>
      <IconButton ref={triggerRef} variant="ghost" size="sm" label="Add workers" title="" disabled={addLocked} aria-busy={addLocked || undefined} icon={icon} />
    </DialogTrigger></Tooltip>;
  }
  return <Tooltip side="right" content={addOff}><span role="group" tabIndex={0} aria-label={addOff} className="inline-flex rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-ui-info"><DialogTrigger asChild>
    <IconButton ref={triggerRef} variant="ghost" size="sm" label="Add workers" title="" disabled icon={icon} />
  </DialogTrigger></span></Tooltip>;
}

function WorkerCountStepper({ count, setCount }: { count: string; setCount: (next: string) => void }) {
  const valid = validWorkerCount(count);
  return <div className="flex h-[var(--ds-h-lg)] items-center rounded-lg border border-ui-stroke-control bg-ui-field focus-within:border-ui-info">
    <button type="button" aria-label="Remove one worker" className={`${STEP_BUTTON} rounded-l-lg`} disabled={!valid || Number(count) <= 1}
        onClick={() => setCount(String(Number(count) - 1))}><Minus aria-hidden className="size-3.5" /></button>
    <input aria-label="Workers" className="h-full w-10 border-0 bg-transparent p-0 text-center tabular-nums outline-none focus-visible:bg-ui-hover [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none" type="number" min={1} step={1} value={count} onChange={event => setCount(event.target.value)} />
    <button type="button" aria-label="Add one worker" className={`${STEP_BUTTON} rounded-r-lg`} disabled={!valid || Number(count) >= Number.MAX_SAFE_INTEGER}
        onClick={() => setCount(String(Number(count) + 1))}><Plus aria-hidden className="size-3.5" /></button>
  </div>;
}

export function AddWorkers({ data, workflows, operations = {}, onAdd, onAdded }: {
  data: SessionsViewState; workflows: readonly WorkflowOption[];
  operations?: Readonly<Record<string, SessionPreviewOperation>>; onAdd: (workflowId: string, count: number) => void; onAdded: () => void;
}) {
  const actionable = data.state === "ready" && !data.stale && data.readOnlyReason === undefined;
  const [addOpen, setAddOpen] = useViewState("addWorkers", false);
  const firstScreenRevealed = useContext(FirstScreenRevealedContext);
  const [workflow, setWorkflow] = useViewState("workerWorkflow", workflows[0]?.id ?? "");
  const [count, setCount] = useState("1");
  const addLocked = operations.add?.state === "pending";
  const selectedWorkflow = workflows.find(item => item.id === workflow) ?? workflows[0];
  const selectedWorkflowId = selectedWorkflow?.id ?? "";
  const validWorkflow = selectedWorkflow !== undefined;
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const addFocusOrigin = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (addOpen) return;
    if (restoreAddFocus(addFocusOrigin.current, addTriggerRef.current)) addFocusOrigin.current = null;
  }, [addOpen, addLocked, data.state, validWorkflow]);
  const add = (event: MouseEvent<HTMLButtonElement>) => {
    addFocusOrigin.current = event.currentTarget.closest('[role="dialog"]');
    onAdd(selectedWorkflowId, Number(count));
    setAddOpen(false);
    onAdded();
  };
  return <Dialog open={addOpen && firstScreenRevealed} onOpenChange={setAddOpen}>
    <AddTrigger addOff={addWorkersBlocked(data, workflows)} addLocked={addLocked} triggerRef={addTriggerRef} />
    <DialogContent title="Add workers" onCloseAutoFocus={event => returnFocus(event, addTriggerRef.current)} className="ui-theme-scope overflow-visible bg-ui-panel font-ui text-ui-primary [--ds-control-bg:var(--ui-field)] [--ds-control-bg-hover:var(--ui-hover)] [--ds-control-fg:var(--ui-primary)] [--ds-border-strong:var(--ui-stroke-control)] [--ds-focus-ring:var(--ui-info)]" size="sm">
      <DialogBody><div className="grid grid-cols-[1fr_auto] items-end gap-3 [--ds-row-control-h:var(--ds-h-lg)]">
        <Field label="Workflow" className="gap-[var(--ds-space-cozy)]!"><Select value={selectedWorkflowId} onChange={event => setWorkflow(event.target.value)}>
          {workflows.map(item => <option key={item.id} value={item.id}>{item.label} · {workersNow(data, item.id)} now</option>)}
        </Select></Field>
        <Field label="Workers" className="gap-[var(--ds-space-cozy)]!"><WorkerCountStepper count={count} setCount={setCount} /></Field>
      </div></DialogBody>
      <DialogFooter><Button variant="secondary" onClick={() => setAddOpen(false)}>Cancel</Button>
          <Button variant="primary" disabled={!validWorkerCount(count) || !validWorkflow || !actionable || addLocked} onClick={add}>{addLabel(count)}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
