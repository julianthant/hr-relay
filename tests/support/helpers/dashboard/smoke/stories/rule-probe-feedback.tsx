import { useEffect, useState, type ReactNode } from "react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "../../../../../../src/dashboard/ds/primitives/dropdown-menu.js";
import {
  Button, Calendar, ChoicePicker, Dialog, DialogBody, DialogContent, DialogTrigger, IconButton, Notice, Popover, PopoverContent, PopoverTrigger, Select,
} from "../../../../../../src/dashboard/ds/ui.js";
import { useToasts } from "../../../../../../src/dashboard/ds/primitives/toast-model.js";
import { LinkedRunsButton } from "../../../../../../src/dashboard/surfaces/run-detail/linked-runs.js";
import { SessionsView } from "../../../../../../src/dashboard/surfaces/sessions/sessions-view.js";
import { QueueMemberTargetSchema } from "../../../../../../src/models/dashboard/projection.js";
import { StoryFrame } from "./story-frame.js";

export function ToastOverSessions() {
  const { toast } = useToasts();
  useEffect(() => {
    const timer = window.setTimeout(() => { toast({ tone: "success", sticky: true, title: "Workers added" }); }, 0);
    return () => { window.clearTimeout(timer); };
  }, [toast]);
  return <>
    <style>{'[data-slot="toast-viewport"] { top: auto !important; bottom: 24px !important; left: 25% !important; }'}</style>
    <SessionsView data={{ state: "ready", workers: [] }} open onOpenChange={() => undefined} onControl={() => undefined} workflows={[]} />
  </>;
}

export function ToastBelowTop() {
  const { toast } = useToasts();
  useEffect(() => {
    const timer = window.setTimeout(() => { toast({ tone: "success", sticky: true, title: "Workers added" }); }, 0);
    return () => { window.clearTimeout(timer); };
  }, [toast]);
  return <>
    <style>{'[data-slot="toast-viewport"] { top: 66px !important; }'}</style>
    <SessionsView data={{ state: "ready", workers: [] }} open={false} onOpenChange={() => undefined} onControl={() => undefined} workflows={[]} />
  </>;
}

export function RaiseToasts() {
  const { toast } = useToasts();
  const [raised, setRaised] = useState(0);
  return <>
    <div><Button onClick={() => { toast({ tone: "success", sticky: true, title: `Result ${String(raised + 1)}` }); setRaised(raised + 1); }}>Raise toast</Button></div>
    <SessionsView data={{ state: "ready", workers: [] }} open onOpenChange={() => undefined} onControl={() => undefined} workflows={[]} />
  </>;
}

export function LateFailure() {
  const [answered, setAnswered] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => { void fetch("/missing-slow-state").finally(() => { setAnswered(true); }); }, 600);
    return () => { window.clearTimeout(timer); };
  }, []);
  return <section aria-label="Runs">{answered ? <p id="answered">Loaded</p> : <p>Loading</p>}</section>;
}

const LONG_RUN = "Synthetic emergency contact batch for every new hire of the autumn quarter";
const LINKED_RUNS = ["First", "Second"].map((place, index) => ({
  relation: "Child" as const, name: `${place} ${LONG_RUN}`, workflow: "Emergency Contact", status: "Running",
  target: QueueMemberTargetSchema.parse({ section: "logs", runId: `00000000-0000-4000-8000-00000000000${String(index + 1)}`, partitionDay: "2026-08-03",
    workflowId: "emergency-contact", label: place, panelKind: "run", status: "running" }),
}));

export function LinkedRunsUnderALabel() {
  const [opened, setOpened] = useState("none");
  return <section aria-label="Run" className="flex items-center gap-4 p-4">
    <LinkedRunsButton entries={LINKED_RUNS} onOpen={({ label }) => setOpened(label)} />
    <p>{`Opened: ${opened}`}</p>
  </section>;
}

export function PopupClickProbe() {
  const action = { className: "queue-date-menu", "data-queue-calendar": "", onClick: () => { document.title = "Clicked shell"; } };
  const narrowed: { className: string } = action;
  return <DropdownMenu>
    <DropdownMenuTrigger>Options</DropdownMenuTrigger>
    <DropdownMenuContent>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>Date</DropdownMenuSubTrigger>
        <DropdownMenuSubContent aria-label="Pick a date" {...narrowed}>
          <div><Calendar autoFocus label="Dashboard date" /></div>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    </DropdownMenuContent>
  </DropdownMenu>;
}

export function LongOptions() {
  const label = "OperationsAndAdministration".repeat(6);
  const [pending, setPending] = useState(false);
  const [requests, setRequests] = useState(0);
  const [team, setTeam] = useState("all");
  const department = <Select aria-label="Department"><option value="staff">{label}</option><option value="all">All</option></Select>;
  return <div className="mt-20 flex w-40 flex-col gap-3 p-2">
    <Notice tone="success" title={`${label} added`} name={label} sticky />
    {department}
    <ChoicePicker label="Team" value={team} options={[{ label: "All", value: "all" }, { label, value: "staff" }]} onChange={setTeam} />
    <Dialog>
      <DialogTrigger asChild><Button>Edit group</Button></DialogTrigger>
      <DialogContent size="sm" title="Edit group"><DialogBody>{department}</DialogBody></DialogContent>
    </Dialog>
    <IconButton label={label} icon={<span aria-hidden>+</span>} />
    <form onSubmit={event => {
      event.preventDefault();
      setRequests(count => count + 1);
      setPending(true);
    }} onReset={() => setPending(false)}>
      <Button type="submit" loading={pending}>Save</Button>
      <IconButton type="submit" label="Apply" icon={<span aria-hidden>+</span>} disabled={pending} loading={pending} />
      <output>{!pending && requests > 0 ? `Saved ${requests}` : ""}</output>
    </form>
  </div>;
}

function PopoverOverPage({ children, held = false }: { children: ReactNode; held?: boolean }) {
  return <StoryFrame>
    <Popover defaultOpen>
      <PopoverTrigger asChild><Button>Opener</Button></PopoverTrigger>
      <PopoverContent title="Planted popover" hideTitle hideClose onEscapeKeyDown={event => { if (held) event.preventDefault(); }}>{children}</PopoverContent>
    </Popover>
    <Button>Behind</Button>
    <button type="button" tabIndex={-1}>Skipped behind</button>
  </StoryFrame>;
}

export const POPOVER_PROBES = {
  "popover-over-page": {
    story: {
      title: "An open popover with faults of its own, over a page button Tab skips",
      render: () => <PopoverOverPage>
        <button type="button"><svg aria-hidden width="12" height="12" /></button>
        <button type="button" tabIndex={-1}>Skipped inside</button>
        <label><input type="checkbox" style={{ opacity: 0 }} /><span>Ringless</span></label>
        <Button>Last inside</Button>
      </PopoverOverPage>,
    },
    finds: { "named-and-focusable": [
      /has no name/u, /"Skipped inside" cannot be reached with the keyboard/u, /"Ringless" shows no focus ring/u,
      /"Skipped behind" cannot be reached with the keyboard/u, /^(?![\s\S]*(?:"Opener"|"Behind"|"Last inside"|Escape))/u,
    ] },
  },
  "popover-holds-escape": {
    story: { title: "An open popover that ignores Escape", render: () => <PopoverOverPage held><Button>Inside</Button></PopoverOverPage> },
    finds: { "named-and-focusable": [/Escape did not return focus/u, /"Behind" was not checked in a popup or on the page/u, /^(?![\s\S]*"Inside")/u] },
  },
};
