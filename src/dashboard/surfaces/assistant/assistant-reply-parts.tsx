import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { Fragment, useId, useState, type ReactNode } from "react";
import { Ban, Check, ChevronRight, Circle, CircleAlert, Copy, Hourglass, X } from "lucide-react";
import type { AssistantDataTarget, AssistantInline, AssistantM1ConversationWire, AssistantPlanStepState, AssistantReplyPart, AssistantSessionView } from "../../../models/dashboard/assistant.js";
import { formatTime } from "../../lib/date-format.js";
import { systemClock } from "../../../rules/time/clock.js";
import { AssistantReply, AssistantText, SentMessage } from "../shell/assistant-thread.js";
import type { AssistantMessage } from "./assistant-model.js";
import { originLabel, type AssistantOrigin } from "./assistant-origin-model.js";
import { isHeading, isRefusal, proposalRow, proposalView, replyBlocks, replyFacts, replyTable, SESSION_CHIP_STATE, sessionStatus, splitProposal,
  type ReplyFact, type ReplyProposal, type ReplyTable, type SaidPart, type SessionStop } from "./assistant-reply-parts-model.js";
import { lastAnswer, stepRows, stepsLabel, turnTime, turnViews, type Sessions } from "./assistant-turns-model.js";
import "./assistant-reply-parts.css";

interface ReplyActions {
  readonly onOpen: (target: AssistantDataTarget) => void;
  readonly onStop: (stop: SessionStop) => void;
}

function Run({ run, onOpen }: { run: AssistantInline; onOpen: ReplyActions["onOpen"] }) {
  switch (run.kind) {
    case "plain": return <>{run.text}</>;
    case "bold": return <strong className="reply-bold">{run.text}</strong>;
    case "value": return <>{run.previous === undefined ? null : <><del className="reply-previous">{run.previous}</del>{" "}</>}<span className="reply-value">{run.value}</span></>;
    case "failure": return <span className="reply-failure">{run.text}</span>;
    case "link": return <a className="reply-link" href="#" onClick={event => { event.preventDefault(); onOpen(run.target); }}>{run.label}</a>;
    default: return run satisfies never;
  }
}

function Runs({ runs, onOpen }: { runs: readonly AssistantInline[]; onOpen: ReplyActions["onOpen"] }) {
  return <>{runs.map((run, index) => <Run key={index} run={run} onOpen={onOpen} />)}</>;
}

const SESSION_MARK: Partial<Record<AssistantSessionView["state"], typeof Check>> = { done: Check, partial: CircleAlert, failed: X, interrupted: X, cancelled: Ban };

const STEP_STATE = {
  pending: { icon: Circle, label: "Not started" }, running: { icon: null, label: "Running" }, done: { icon: Check, label: "Done" },
  failed: { icon: X, label: "Failed" }, skipped: { icon: Ban, label: "Skipped" }, "waiting-for-yes": { icon: Hourglass, label: "Waiting for your yes" },
} as const satisfies Record<AssistantPlanStepState, { icon: unknown; label: string }>;

function PlanSteps({ part, onOpen }: { part: Extract<AssistantReplyPart, { kind: "plan" }>; onOpen: ReplyActions["onOpen"] }) {
  return <ol className="reply-plan">{part.steps.map((step, index) => {
    const { icon: Icon, label } = STEP_STATE[step.state];
    return <li key={index} className="reply-step" data-state={step.state}>
      {Icon ? <Icon className="reply-step-icon" aria-hidden /> : <span className="reply-spinner reply-step-icon" aria-hidden />}
      <span className="sr-only">{label}: </span><span className="reply-step-text"><Runs runs={step.runs} onOpen={onOpen} /></span>
    </li>;
  })}</ol>;
}

function SessionChip({ label, status, state, outcome, stop }: {
  label: string; status: string; state: string | undefined; outcome?: AssistantSessionView["state"] | undefined; stop?: (() => void) | undefined;
}) {
  const id = useId();
  const Mark = outcome === undefined ? Circle : SESSION_MARK[outcome];
  return <div className="reply-session" data-state={state}>
    {state === "running" || state === "stopping" ? <span className="reply-spinner" aria-hidden /> : Mark ? <Mark className="reply-session-mark" data-outcome={outcome} aria-hidden /> : null}
    <span className="reply-session-copy" role="status"><span id={`${id}-label`}>{label}</span><small id={`${id}-meta`}>{status}</small></span>
    {stop ? <button type="button" className="reply-stop" aria-describedby={`${id}-label ${id}-meta`} onClick={stop}>Stop</button> : null}
  </div>;
}

type SessionPart = Extract<AssistantReplyPart, { kind: "session" }>;

function Steps({ steps, sessions, session }: { steps: readonly SessionPart[]; sessions: ReadonlyMap<string, AssistantSessionView> | undefined; session: (part: SessionPart) => ReactNode }) {
  const Mark = steps.every(({ runId }) => sessions?.get(runId)?.state === "done") ? Check : CircleAlert;
  return <details className="reply-fold">
    <summary><Mark className="reply-session-mark" aria-hidden />{stepsLabel(steps, sessions)}<ChevronRight aria-hidden /></summary>
    <div className="reply-fold-steps">{steps.map(step => <Fragment key={step.runId}>{session(step)}</Fragment>)}</div>
  </details>;
}

type Bullets = Extract<AssistantReplyPart, { kind: "bullets" }>;

function Facts({ facts, onOpen }: { facts: readonly ReplyFact[]; onOpen: ReplyActions["onOpen"] }) {
  return <dl className="reply-facts">{facts.map(({ label, value }, row) => <Fragment key={row}><dt>{label}</dt><dd><Runs runs={value} onOpen={onOpen} /></dd></Fragment>)}</dl>;
}

function Table({ table: { names, rows, fits }, onOpen }: { table: ReplyTable; onOpen: ReplyActions["onOpen"] }) {
  if (!fits) return <ul className="reply-rows">{rows.map(([first, ...others], row) => <li key={row} className="reply-record">
    <div className="reply-record-name"><span className="sr-only">{names[0]}: </span><Runs runs={first} onOpen={onOpen} /></div>
    <Facts facts={others.map((value, column) => ({ label: names[column + 1], value }))} onOpen={onOpen} />
  </li>)}</ul>;
  return <table className="reply-table">
    <thead><tr>{names.map((name, column) => <th key={column} scope="col">{name}</th>)}</tr></thead>
    <tbody>{rows.map(([first, ...others], row) => <tr key={row}>
      <th scope="row"><Runs runs={first} onOpen={onOpen} /></th>{others.map((value, column) => <td key={column}><Runs runs={value} onOpen={onOpen} /></td>)}
    </tr>)}</tbody>
  </table>;
}

function Bullets({ part: { items, start }, onOpen }: { part: Bullets; onOpen: ReplyActions["onOpen"] }) {
  const rows = items.map((runs, item) => <li key={item}><Runs runs={runs} onOpen={onOpen} /></li>);
  if (start !== undefined) return <ol className="reply-bullets" start={start} data-wide={start + items.length > 10 || undefined}>{rows}</ol>;
  const facts = replyFacts(items), table = replyTable(items);
  if (facts) return <Facts facts={facts} onOpen={onOpen} />;
  return table ? <Table table={table} onOpen={onOpen} /> : <ul className="reply-bullets">{rows}</ul>;
}

function Said({ part, onOpen }: { part: SaidPart; onOpen: ReplyActions["onOpen"] }) {
  if (part.kind === "plan") return <PlanSteps part={part} onOpen={onOpen} />;
  if (part.kind === "bullets") return <Bullets part={part} onOpen={onOpen} />;
  if (isRefusal(part)) return <p className="reply-text reply-refusal"><CircleAlert aria-hidden /><span><Runs runs={part.runs} onOpen={onOpen} /></span></p>;
  return <p className={isHeading(part) ? "reply-text reply-heading" : "reply-text"}><Runs runs={part.runs} onOpen={onOpen} /></p>;
}

function SaidParts({ parts, onOpen }: { parts: readonly SaidPart[]; onOpen: ReplyActions["onOpen"] }) {
  return <>{parts.map((part, at) => <Said key={at} part={part} onOpen={onOpen} />)}</>;
}

const PROPOSAL_ICON = { open: Hourglass, answered: Check, superseded: Ban } as const satisfies Record<ReplyProposal["state"], unknown>;
const repliedYes = (at: string) => `You replied yes · ${formatTime(at)}`;

function ProposalSaid({ part, onOpen }: { part: SaidPart; onOpen: ReplyActions["onOpen"] }) {
  const rows = part.kind === "bullets" ? part.items.map(proposalRow) : [];
  if (rows.length === 0 || rows.includes(undefined)) return <Said part={part} onOpen={onOpen} />;
  return <ul className="reply-rows">{rows.map((row, index) => row && <li key={index} className="reply-person">
    <Run run={row.name} onOpen={onOpen} />
    {row.rest.length > 0 && <span><span className="sr-only"> · </span><Runs runs={row.rest} onOpen={onOpen} /></span>}
  </li>)}</ul>;
}

function Proposal({ said, request, proposal, onOpen }: { said: readonly SaidPart[]; request: SaidPart | undefined; proposal: ReplyProposal; onOpen: ReplyActions["onOpen"] }) {
  const Icon = PROPOSAL_ICON[proposal.state], { heading, shown, browser, ask } = proposalView(said, request);
  const asked = ask ? <p className="reply-text"><span className="reply-ask">{ask.lead}</span>{ask.rest}</p> : request && <Said part={request} onOpen={onOpen} />;
  const line = proposal.state === "open" ? asked
    : <p className="reply-text">{proposal.state === "answered" ? repliedYes(proposal.answer.at) : "Closed without a yes"}</p>;
  return <AssistantReply><div className="reply-proposal" data-state={proposal.state}>
    {said.length > 0 && <div className="reply-proposal-said">
      {heading && <p className="reply-text reply-proposal-title">{heading.title}</p>}
      {heading?.lead && <p className="reply-text reply-proposal-mode">{heading.lead}</p>}
      {shown.map((part, at) => <ProposalSaid key={at} part={part} onOpen={onOpen} />)}
      {browser && <Facts facts={[browser]} onOpen={onOpen} />}
    </div>}
    {line && <div className="reply-proposal-confirm"><Icon aria-hidden />{line}</div>}
  </div></AssistantReply>;
}

export function AssistantReplyParts({ parts, proposal, sessions, crossCheck, onOpen, onStop }: ReplyActions & {
  parts: readonly AssistantReplyPart[]; proposal?: ReplyProposal | undefined; sessions?: ReadonlyMap<string, AssistantSessionView>;
  crossCheck?: NonNullable<AssistantM1ConversationWire["crossCheck"]> & { onStop: (() => void) | undefined };
}) {
  const writable = useDashboardReadOnlyReason() === undefined;
  const { before, said, request } = splitProposal(parts, proposal);
  const session = ({ runId, label, meta }: SessionPart) => {
    const view = sessions?.get(runId), stop = view?.stop;
    return <SessionChip label={view?.label ?? label} state={view && SESSION_CHIP_STATE[view.state]} outcome={view?.state}
      status={view === undefined ? meta : sessionStatus(view)} stop={stop && writable ? () => onStop(stop) : undefined} />;
  };
  return <>{crossCheck && <AssistantReply><SessionChip label={crossCheck.label} state={crossCheck.stopping ? "stopping" : "running"}
    status={`${String(crossCheck.completed)} of ${String(crossCheck.total)} rows${crossCheck.stopping ? " · Stopping" : ""}`}
    stop={crossCheck.stopping ? undefined : crossCheck.onStop} /></AssistantReply>}{stepRows(replyBlocks(before), sessions).map((block, index) => {
    if (Array.isArray(block)) return <AssistantReply key={index}><SaidParts parts={block} onOpen={onOpen} /></AssistantReply>;
    switch (block.kind) {
      case "session": return <AssistantReply key={index}>{session(block)}</AssistantReply>;
      case "steps": return <AssistantReply key={index}>{block.steps.length === 1 ? session(block.steps[0]) : <Steps steps={block.steps} sessions={sessions} session={session} />}</AssistantReply>;
      case "answered": return block.attribution.kind === "assistant"
        ? <p key={index} className="reply-answered"><Check aria-hidden />{repliedYes(block.at)}</p> : null;
      default: return block satisfies never;
    }
  })}{proposal && (request !== undefined || said.length > 0) && <Proposal said={said} request={request} proposal={proposal} onOpen={onOpen} />}</>;
}

type ReplyContext = ReplyActions & Readonly<{ sessions: Sessions; currentOrigin: AssistantOrigin }>;

function OriginNote({ label }: { label: string | undefined }) {
  return label === undefined ? null : <span className="hub-caption block" data-assistant-origin="">{label}</span>;
}

function Reply({ message, context: { sessions, currentOrigin, onOpen, onStop } }: { message: AssistantMessage; context: ReplyContext }) {
  const origin = <OriginNote label={originLabel(message.origin, currentOrigin)} />;
  if (message.code !== undefined) return message.code === "ASSISTANT_CANCELLED"
    ? <AssistantReply>{origin}<p role="status" className="reply-session"><Ban className="reply-session-mark" aria-hidden />{message.text}</p></AssistantReply> : null;
  if (message.parts === undefined) return <>{origin}<AssistantText text={message.text} /></>;
  return <>{origin}<AssistantReplyParts parts={message.parts} proposal={message.proposal} sessions={sessions} onOpen={onOpen} onStop={onStop} /></>;
}

const COPY_WORDS = { idle: "Copy", copied: "Copied", failed: "Could not copy" } as const;

function CopyReply({ text }: { text: string }) {
  const [state, setState] = useState<keyof typeof COPY_WORDS>("idle");
  const reset = () => setState("idle");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  };
  return <div className="hub-reply-actions">
    <button type="button" className="hub-icon" aria-label="Copy" title={COPY_WORDS[state]} onClick={() => { void copy(); }} onPointerLeave={reset} onBlur={reset}>
      {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}</button>
    <span role="status" className="hub-sr-only">{state === "idle" ? "" : COPY_WORDS[state]}</span>
  </div>;
}

export function AssistantTranscript({ messages, active, ...context }: ReplyContext & { messages: readonly AssistantMessage[]; active: boolean }) {
  const turns = turnViews(messages, context.sessions, { active, now: new Date(systemClock.nowMs()) });
  const copied = active ? undefined : lastAnswer(messages);
  const replies = (shown: readonly AssistantMessage[]) => shown.map(message => <Reply key={message.id} message={message} context={context} />);
  return <>
    {turns.map(({ key, asked, startedAt, worked, earlier, shown }) => <Fragment key={key}>
      {startedAt && <time className="hub-turn-time" dateTime={startedAt}>{turnTime(startedAt)}</time>}
      {asked && <SentMessage files={asked.attachments}><OriginNote label={originLabel(asked.origin, context.currentOrigin)} />{asked.text}</SentMessage>}
      {worked && <details className="reply-fold"><summary>Worked for {worked}<ChevronRight aria-hidden /></summary><div className="reply-fold-steps">{replies(earlier)}</div></details>}
      {replies(shown)}
    </Fragment>)}
    {copied !== undefined && <CopyReply key={messages.at(-1)?.id} text={copied} />}
  </>;
}
