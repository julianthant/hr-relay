import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { Fragment, useId, type ReactNode } from "react";
import { Ban, Check, Circle, CircleAlert, Hourglass, TriangleAlert, X } from "lucide-react";
import type { AssistantDataTarget, AssistantInline, AssistantM1ConversationWire, AssistantPlanStepState, AssistantReplyPart, AssistantSessionView } from "../../../models/dashboard/assistant.js";
import { NoticeLine } from "../../ds/ui.js";
import { formatTime } from "../../lib/date-format.js";
import { AssistantReply } from "../shell/assistant-thread.js";
import { isHeading, isRefusal, proposalRow, proposalTitle, replyBlocks, replyFacts, replyRecords, requestLead, SESSION_CHIP_STATE, sessionStatus, splitProposal,
  type ReplyProposal, type SaidPart, type SessionStop } from "./assistant-reply-parts-model.js";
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
  const Mark = outcome && SESSION_MARK[outcome];
  return <div className="reply-session" data-state={state}>
    {state === "running" || state === "stopping" ? <span className="reply-spinner" aria-hidden /> : Mark ? <Mark className="reply-session-mark" data-outcome={outcome} aria-hidden /> : null}
    <span className="reply-session-copy" role="status"><span id={`${id}-label`}>{label}</span><small id={`${id}-meta`}>{status}</small></span>
    {stop ? <button type="button" className="reply-stop" aria-describedby={`${id}-label ${id}-meta`} onClick={stop}>Stop</button> : null}
  </div>;
}

export function ThreadNotice({ role, children }: { role: "alert" | "status"; children: ReactNode }) {
  return <NoticeLine live={role} icon={<TriangleAlert className="text-ui-muted" />} title={children} />;
}

type Bullets = Extract<AssistantReplyPart, { kind: "bullets" }>;

function Bullets({ part, onOpen }: { part: Bullets; onOpen: ReplyActions["onOpen"] }) {
  const facts = part.start === undefined ? replyFacts(part.items) : undefined;
  if (facts) return <dl className="reply-facts">{facts.map(({ label, value }, row) => <Fragment key={row}><dt>{label}</dt><dd><Runs runs={value} onOpen={onOpen} /></dd></Fragment>)}</dl>;
  const records = part.start === undefined ? replyRecords(part.items) : undefined;
  if (records) return <ul className="reply-rows">{records.map((record, row) => <li key={row} className="reply-record">{record.map(({ label, value }) =>
    <span key={label}><span className="reply-label">{label}: </span>{value}</span>)}</li>)}</ul>;
  const items = part.items.map((runs, item) => <li key={item}><Runs runs={runs} onOpen={onOpen} /></li>);
  return part.start === undefined ? <ul className="reply-bullets">{items}</ul> : <ol className="reply-bullets" start={part.start}>{items}</ol>;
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

function ProposalRequest({ part, onOpen }: { part: SaidPart; onOpen: ReplyActions["onOpen"] }) {
  const request = requestLead(part);
  return request ? <p className="reply-text"><span className="reply-ask">{request[0]}</span>{request[1]}</p> : <Said part={part} onOpen={onOpen} />;
}

function Proposal({ said, request, proposal, onOpen }: { said: readonly SaidPart[]; request: SaidPart | undefined; proposal: ReplyProposal; onOpen: ReplyActions["onOpen"] }) {
  const Icon = PROPOSAL_ICON[proposal.state], heading = proposalTitle(said[0]);
  const line = proposal.state === "open" ? request && <ProposalRequest part={request} onOpen={onOpen} />
    : <p className="reply-text">{proposal.state === "answered" ? repliedYes(proposal.answer.at) : "Closed without a yes"}</p>;
  return <AssistantReply><div className="reply-proposal" data-state={proposal.state}>
    {said.length > 0 && <div className="reply-proposal-said">
      {heading && <p className="reply-text reply-proposal-title">{heading.title}</p>}
      {heading?.lead && <p className="reply-text reply-proposal-mode">{heading.lead}</p>}
      {(heading ? said.slice(1) : said).map((part, at) => <ProposalSaid key={at} part={part} onOpen={onOpen} />)}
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
  return <>{crossCheck && <AssistantReply><SessionChip label={crossCheck.label} state={crossCheck.stopping ? "stopping" : "running"}
    status={`${String(crossCheck.completed)} of ${String(crossCheck.total)} rows${crossCheck.stopping ? " · Stopping" : ""}`}
    stop={crossCheck.stopping ? undefined : crossCheck.onStop} /></AssistantReply>}{replyBlocks(before).map((block, index) => {
    if (Array.isArray(block)) return <AssistantReply key={index}><SaidParts parts={block} onOpen={onOpen} /></AssistantReply>;
    switch (block.kind) {
      case "session": {
        const view = sessions?.get(block.runId), stop = view?.stop;
        return <AssistantReply key={index}><SessionChip label={view?.label ?? block.label}
          state={view === undefined ? undefined : SESSION_CHIP_STATE[view.state]} outcome={view?.state}
          status={view === undefined ? block.meta : sessionStatus(view)}
          stop={stop && writable ? () => onStop(stop) : undefined} /></AssistantReply>;
      }
      case "answered": return block.attribution.kind === "assistant"
        ? <p key={index} className="reply-answered"><Check aria-hidden />{repliedYes(block.at)}</p> : null;
      default: return block satisfies never;
    }
  })}{proposal && (request !== undefined || said.length > 0) && <Proposal said={said} request={request} proposal={proposal} onOpen={onOpen} />}</>;
}
