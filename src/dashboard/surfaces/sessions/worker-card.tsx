import { Loader2, Monitor, Pause, Play, RotateCw, Square, Trash2 } from "lucide-react";
import { Button, FailureNotice, Tooltip } from "../../ds/ui.js";
import { IconActionButton } from "../shared/actions/icon-action-button.js";
import { cn } from "../../lib/class-names.js";
import { systemClock } from "../../../rules/time/clock.js";
import { IDLE_REFRESH_MS, type IdleSessionCountdown } from "./session-idle-model.js";
import { SESSION_STATE_LABELS, sessionStateColor, type SessionControl, type SessionWorker } from "./sessions-view-model.js";
import type { SessionPreviewOperation } from "./session-preview-contract.js";
import { workerElapsedSeconds } from "./session-panel-model.js";
import { formatDuration } from "../../lib/date-format.js";
import { useServedView } from "../../state/served-clock.js";

type WorkerBrowser = SessionWorker["browsers"][number];
const BROWSER_WORD: Record<WorkerBrowser["state"], string> = { ready: "Open", active: "In use", starting: "Opening", unopened: "Not opened", closed: "Closed", unavailable: "Unavailable", failed: "Failed", "needs-duo": "Needs Duo", "signed-out": "Signed out" };
const BROWSER_TONE: Record<WorkerBrowser["state"], string> = { ready: "text-ui-positive", active: "text-ui-info", starting: "text-ui-warning", unopened: "text-ui-muted", closed: "text-ui-muted", unavailable: "text-ui-warning", failed: "text-ui-danger", "needs-duo": "text-ui-warning", "signed-out": "text-ui-warning" };
const MAX_SYSTEMS = 4;

function cardNote(worker: SessionWorker): string | undefined {
  if (worker.state === "failed" || worker.state === "stopped" || worker.state === "idle" || worker.state === "unavailable") return worker.problem;
  if (worker.timeline?.some(node => node.state === "failed")) return "This step failed.";
  return worker.note;
}

function BrowserRow({ browser }: { browser: WorkerBrowser }) {
  const detail = [browser.name, browser.reason].filter(Boolean).join(" · ");
  const row = <>
    <span className="flex min-w-0 items-center gap-1"><Monitor aria-hidden className="size-3 shrink-0 text-ui-muted" /><span className="truncate font-medium text-ui-primary">{browser.label}</span></span>
    <span className={cn("shrink-0 whitespace-nowrap", BROWSER_TONE[browser.state])}>{BROWSER_WORD[browser.state]}</span>
  </>;
  const name = [browser.name ?? browser.label, BROWSER_WORD[browser.state], browser.reason].filter(Boolean).join(". ");
  return <li className="flex min-h-8 min-w-0 items-center rounded-md bg-[var(--ds-worker-chip-bg)] text-caption">{detail === ""
    ? <div className="flex min-w-0 flex-1 items-center justify-between gap-2 px-2 py-1">{row}</div>
    : <Tooltip content={detail}><div tabIndex={0} role="group" aria-label={name} className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ui-info">{row}</div></Tooltip>}</li>;
}

function Browsers({ worker, wide }: { worker: SessionWorker; wide: boolean }) {
  if (worker.browsers.length === 0) return <p className="m-0 min-h-[4.5rem] flex-1 py-3 text-caption text-ui-muted">{worker.browsersNote ?? "No browser sessions open"}</p>;
  return <ul aria-label={`${worker.label} systems`}
    className={cn("m-0 grid min-h-[4.5rem] flex-1 list-none content-start gap-1.5 py-3 pl-0", wide ? "grid-cols-3" : "grid-cols-2")}>
    {worker.browsers.map(browser => <BrowserRow key={browser.id} browser={browser} />)}</ul>;
}

function WorkerElapsed({ worker }: { worker: SessionWorker }) {
  const card = worker.authority;
  const elapsed = useServedView("", now => card === undefined || card.state === "idle" || now === "" ? worker.elapsed : formatDuration(workerElapsedSeconds(card, now)));
  return <span className="flex h-7 items-center text-caption tabular-nums text-ui-muted">{elapsed !== undefined && worker.state === "running" ? `Working · ${elapsed}` : elapsed ?? (worker.state === "idle" ? "Available" : worker.state === "unavailable" ? "" : "Not measured")}</span>;
}

type WorkerCardProps = { worker: SessionWorker; countdown?: IdleSessionCountdown; operation?: SessionPreviewOperation; disabled?: boolean; onControl: (id: string, control: SessionControl) => void };

function WorkerStatus({ worker, countdown, removing, note }: { worker: SessionWorker; countdown?: IdleSessionCountdown; removing: boolean; note: string | undefined }) {
  const mark = removing ? <Loader2 aria-hidden className="size-3 animate-spin motion-reduce:animate-none" />
    : worker.state === "idle" && countdown ? <IdleRefreshRing countdown={countdown} /> : <span aria-hidden className="size-1.5 rounded-full bg-current" />;
  const word = removing ? "Removing" : SESSION_STATE_LABELS[worker.state];
  const status = <span {...(note === undefined ? {} : { tabIndex: 0, role: "group", "aria-label": `${word}. ${note}` })}
    className={cn("inline-flex shrink-0 items-center gap-1.5 pt-0.5 text-caption", sessionStateColor(worker.state))}>
    {mark}{word}</span>;
  return note === undefined ? status : <Tooltip content={note} variant="wrap">{status}</Tooltip>;
}

function WorkerControls({ worker, locked, onControl }: { worker: SessionWorker; locked: boolean; onControl: (id: string, control: SessionControl) => void }) {
  const icon = (label: string, control: SessionControl, Glyph: typeof Pause) => <IconActionButton tone="muted" label={label} disabled={locked} icon={<Glyph aria-hidden className="size-3.5" />} onClick={() => onControl(worker.id, control)} />;
  if (worker.state === "failed" || worker.state === "stopped") {
    return <Button size="sm" variant="secondary" className="h-6 gap-1 px-2" disabled={locked} aria-label="Restart"
      icon={<RotateCw aria-hidden className="size-3.5" />} onClick={() => onControl(worker.id, "retry")}>Restart</Button>;
  }
  return <>{worker.state === "running" && icon("Pause", "pause", Pause)}{worker.state === "paused" && icon("Resume", "resume", Play)}
    {worker.state === "unavailable" ? null : worker.state !== "idle" ? icon("Stop", "stop", Square) : icon("Remove worker", "remove", Trash2)}</>;
}

export function WorkerCard({ worker, countdown, operation, disabled = false, onControl }: WorkerCardProps) {
  const pending = operation?.state === "pending";
  const locked = disabled || pending;
  const removing = pending && operation.request.action === "remove";
  const note = cardNote(worker);
  const wide = worker.browsers.length > MAX_SYSTEMS;
  return <article aria-label={`${worker.label} · ${worker.workflow}`} className={cn("flex shrink-0 flex-col rounded-xl border border-ui-stroke bg-[var(--ds-worker-card-bg)] px-3.5 pb-2.5 pt-3.5", wide ? "w-[32rem]" : "w-[25rem]")}>
    <header className="flex items-start justify-between gap-3">
      <Tooltip content={worker.workflow} whenCut><h3 className="m-0 min-w-0 truncate text-control font-semibold">{worker.workflow}</h3></Tooltip>
      <WorkerStatus worker={worker} countdown={countdown} removing={removing} note={note} /></header>
    <Tooltip content={worker.subject ?? "No run assigned"} whenCut><p className="mb-0 mt-1 truncate text-caption text-ui-secondary">{worker.subject ?? "No run assigned"}</p></Tooltip>
    <Browsers worker={worker} wide={wide} />
    <div className="mb-2 h-8 shrink-0">{!removing && <WorkerOperationNote operation={operation} />}</div>
    <footer className="flex items-center justify-between gap-2 border-t border-ui-stroke pt-2"><WorkerElapsed worker={worker} /><span className="flex h-7 items-center gap-1">
      <WorkerControls worker={worker} locked={locked} onControl={onControl} />
    </span></footer>
  </article>;
}

export function StartingCard({ workflow, count }: { workflow: string; count: number }) {
  return <ul aria-label="Workers being added" className="m-0 flex shrink-0 list-none p-0"><li aria-busy className="flex w-[25rem] flex-col rounded-xl border border-ui-stroke bg-[var(--ds-worker-card-bg)] px-3.5 pb-2.5 pt-3.5">
    <header className="flex items-start justify-between gap-3">
      <Tooltip content={workflow} whenCut><h3 className="m-0 min-w-0 truncate text-control font-semibold">{workflow}{count > 1 && <span className="text-ui-muted"> × {count}</span>}</h3></Tooltip>
      <span className={cn("inline-flex shrink-0 items-center gap-1.5 pt-0.5 text-caption", sessionStateColor("starting"))}>
        <Loader2 aria-hidden className="size-3 animate-spin motion-reduce:animate-none" />{SESSION_STATE_LABELS.starting}</span></header>
    <p className="mb-0 mt-1 truncate text-caption text-ui-secondary">No run assigned</p>
    <p className="m-0 min-h-[4.5rem] flex-1 py-3 text-caption text-ui-muted">No browser sessions open</p>
    <footer className="border-t border-ui-stroke pt-2"><span className="flex h-7" /></footer>
  </li></ul>;
}

export function IdleRefreshRing({ countdown }: { countdown: IdleSessionCountdown }) {
  const seconds = useServedView("", () => Math.ceil(Math.max(0, countdown.dueAt - systemClock.nowMs()) / 1000));
  const label = countdown.waiting ? 'Checking the session' : `Refreshes in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} to stay signed in`;
  return <Tooltip content={label}>
    <span role="img" aria-label={label} className="inline-flex size-4 shrink-0 text-ui-secondary">
      <svg aria-hidden viewBox="0 0 20 20" className="size-4 -rotate-90">
        <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" opacity=".25" strokeWidth="2" />
        <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
          pathLength="1" strokeDasharray="1" strokeDashoffset={1 - seconds * 1000 / IDLE_REFRESH_MS} />
      </svg>
    </span>
  </Tooltip>;
}

function WorkerOperationNote({ operation }: { operation?: SessionPreviewOperation }) {
  if (!operation) return null;
  if (operation.state === "refused") {
    const { message } = operation;
    const action = message.replace(/\.$/u, "").split(". ").at(-1);
    const short = message.endsWith("already finished or changed") ? "Run changed, check it again" : action;
    return <Tooltip content={message} variant="wrap">
      <div data-worker-operation="" role="group" aria-label={message} tabIndex={0}>
        <FailureNotice form="row" className="py-[3px] [&_span]:line-clamp-1" sentence={short || "Could not change this worker"} />
      </div>
    </Tooltip>;
  }
  if (operation.request.action === "refresh") return null;
  return <div role="status" className="truncate text-caption text-ui-secondary">{operation.message}</div>;
}
