import { Fragment, memo, useId, useState, type MouseEvent } from "react";
import { Ban, Check, ChevronRight, CircleAlert, Copy } from "lucide-react";
import type { AssistantDataTarget, AssistantInline, AssistantProposalFact, AssistantReplyPart } from "../../../models/dashboard/assistant.js";
import { formatTime } from "../../lib/date-format.js";
import { systemClock } from "../../../rules/time/clock.js";
import { Tooltip } from "../../ds/ui.js";
import { AssistantReply, AssistantText, SentMessage } from "../shell/assistant-thread.js";
import { approvalView, type ApprovalBlock } from "./assistant-approval-model.js";
import { startedRunIds } from "./assistant-chat-reads-model.js";
import type { AssistantMessage } from "./assistant-model.js";
import { originLabel, type AssistantOrigin } from "./assistant-origin-model.js";
import { isHeading, isRefusal, replyBlocks, splitProposal, type ReplyProposal, type SplitProposal } from "./assistant-reply-parts-model.js";
import { replyFacts, replyTable, startedTables, type ReplyFact, type ReplyTable, type Sessions } from "./assistant-table-model.js";
import { lastAnswer, turnTime, turnViews } from "./assistant-turns-model.js";
import "./assistant-reply-parts.css";

type OnOpen = (target: AssistantDataTarget) => void;

function Run({ run, onOpen }: { run: AssistantInline; onOpen: OnOpen }) {
  switch (run.kind) {
    case "plain": return <>{run.text}</>;
    case "bold": return <strong className="reply-bold">{run.text}</strong>;
    case "value": return <>{run.previous === undefined ? null : <><del className="reply-previous">{run.previous}</del>{" "}</>}<span className="reply-value">{run.value}</span></>;
    case "failure": return <span className="reply-failure">{run.text}</span>;
    case "link": return <a className="reply-link" href="#" onClick={event => { event.preventDefault(); onOpen(run.target); }}>{run.label}</a>;
    default: return run satisfies never;
  }
}

function Runs({ runs, onOpen }: { runs: readonly AssistantInline[]; onOpen: OnOpen }) {
  return <>{runs.map((run, index) => <Run key={index} run={run} onOpen={onOpen} />)}</>;
}

type Bullets = Extract<AssistantReplyPart, { kind: "bullets" }>;

function Facts({ facts, onOpen }: { facts: readonly ReplyFact[]; onOpen: OnOpen }) {
  return <dl className="reply-facts">{facts.map(({ label, value }, row) => <Fragment key={row}><dt>{label}</dt><dd><Runs runs={value} onOpen={onOpen} /></dd></Fragment>)}</dl>;
}

const FIRST_ROWS = 8;

type ServedFacts = readonly AssistantProposalFact[];
const NO_FACTS: ServedFacts = [];

function FactRows({ facts, columns, below }: { facts: ServedFacts; columns: number; below: boolean }) {
  const id = useId();
  return <>{facts.map(({ label, value, saves }, row) => <tr key={label} className="ds-table-row reply-fact" data-first={(below && row === 0) || undefined} data-saves={saves}>
    <th scope="row" id={`${id}${String(row)}`} className="ds-table-cell ds-table-held">{label}</th>
    <td headers={`${id}${String(row)}`} className="ds-table-cell" data-align="right" colSpan={Math.max(1, columns - 1)}><span className="reply-fact-value">{value}</span></td>
  </tr>)}</>;
}

function FactTable({ facts }: { facts: ServedFacts }) {
  return <div className="reply-list"><table className="ds-table" data-kind="sheet" data-on="panel" data-density="tight">
    <tbody className="ds-table-body"><FactRows facts={facts} columns={2} below={false} /></tbody>
  </table></div>;
}

function AnswerRow({ cells: [first, ...others], wide, onOpen }: { cells: ReplyTable["rows"][number]; wide: number | undefined; onOpen: OnOpen }) {
  const target = first.find(run => run.kind === "link")?.target;
  const open = target && ((event: MouseEvent) => { if (!event.defaultPrevented) onOpen(target); });
  const arrow = target && <ChevronRight aria-hidden className="reply-open" />;
  return <tr className="ds-table-row" data-interactive={target && ""} onClick={open}>
    <th scope="row" colSpan={wide} className="ds-table-cell ds-table-held"><Runs runs={first} onOpen={onOpen} />{others.length === 0 && arrow}</th>
    {others.map((value, column) => <td key={column} className="ds-table-cell"><Runs runs={value} onOpen={onOpen} />{column === others.length - 1 && arrow}</td>)}
  </tr>;
}

type AnswerTableProps = { table: ReplyTable; facts?: ServedFacts; whole?: boolean; onOpen: OnOpen };

function AnswerTable({ table: { title, note, names, rows }, facts = NO_FACTS, whole = false, onOpen }: AnswerTableProps) {
  const id = useId(), [all, setAll] = useState(false);
  const shown = whole || all ? rows : rows.slice(0, FIRST_ROWS), valued = facts.length > 0, wide = valued && names.length === 1 ? 2 : undefined;
  const more = shown.length < rows.length && <button type="button" className="reply-more" onClick={() => setAll(true)}>Show all {rows.length}</button>;
  return <div className="reply-list">
    {title !== undefined && <p className="reply-text"><span id={id} className="reply-heading">{title}</span>{note && ` ${note}`}</p>}
    <div className="reply-table">
      <div className="ds-table-scroll" role="region" {...(title === undefined ? { "aria-label": `Table: ${names.join(", ")}` } : { "aria-labelledby": id })} tabIndex={0}>
        <table className="ds-table" data-kind="sheet" data-on="panel" data-density="tight">
          <thead className="ds-table-header"><tr className="ds-table-row">{names.map((name, column) =>
            <th key={column} scope="col" colSpan={wide} className={column === 0 ? "ds-table-cell ds-table-held" : "ds-table-cell"}>{name}</th>)}</tr></thead>
          <tbody className="ds-table-body">
            {shown.map((cells, row) => <AnswerRow key={row} cells={cells} wide={wide} onOpen={onOpen} />)}
            {valued && more && <tr className="ds-table-row"><td className="ds-table-cell reply-more-cell" colSpan={Math.max(2, names.length)}>{more}</td></tr>}
            <FactRows facts={facts} columns={names.length} below />
          </tbody>
        </table>
      </div>
    </div>
    {!valued && more}
  </div>;
}

function Bullets({ part, whole, onOpen }: { part: Bullets; whole: boolean; onOpen: OnOpen }) {
  const { items, start } = part;
  const rows = items.map((runs, item) => <li key={item}><Runs runs={runs} onOpen={onOpen} /></li>);
  if (start !== undefined) return <ol className="reply-bullets" start={start} data-wide={start + items.length > 10 || undefined}>{rows}</ol>;
  const facts = replyFacts(items), table = replyTable(part);
  if (facts) return <Facts facts={facts} onOpen={onOpen} />;
  return table ? <AnswerTable table={table} whole={whole} onOpen={onOpen} /> : <ul className="reply-bullets">{rows}</ul>;
}

function Said({ part, whole = false, onOpen }: { part: ApprovalBlock; whole?: boolean; onOpen: OnOpen }) {
  if (part.kind === "table") return <AnswerTable table={part.table} facts={part.facts} whole={whole} onOpen={onOpen} />;
  if (part.kind === "facts") return <FactTable facts={part.facts} />;
  if (part.kind === "bullets") return <Bullets part={part} whole={whole} onOpen={onOpen} />;
  if (isRefusal(part)) return <p className="reply-text reply-marked" data-mark="refusal"><CircleAlert aria-hidden /><span><Runs runs={part.runs} onOpen={onOpen} /></span></p>;
  return <p className={isHeading(part) ? "reply-text reply-heading" : "reply-text"}><Runs runs={part.runs} onOpen={onOpen} /></p>;
}

function SaidParts({ parts, whole = false, onOpen }: { parts: readonly ApprovalBlock[]; whole?: boolean; onOpen: OnOpen }) {
  return <>{parts.map((part, at) => <Said key={at} part={part} whole={whole} onOpen={onOpen} />)}</>;
}

const repliedYes = (at: string) => `You replied yes · ${formatTime(at)}`;

function Approval({ split, proposal, sessions, onOpen }: {
  split: SplitProposal; proposal: ReplyProposal; sessions: Sessions | undefined; onOpen: OnOpen;
}) {
  const { blocks, linked } = approvalView(split, proposal, sessions), Icon = proposal.state === "answered" ? Check : Ban;
  return <AssistantReply>
    <SaidParts parts={blocks} whole={proposal.state === "open"} onOpen={onOpen} />
    {proposal.state !== "open" && !linked && <div className="reply-marked" data-mark={proposal.state}><Icon aria-hidden />
      <p className="reply-text">{proposal.state === "answered" ? repliedYes(proposal.answer.at) : "Closed without a yes"}</p></div>}
  </AssistantReply>;
}

export function AssistantReplyParts({ parts, proposal, sessions, onOpen }: {
  parts: readonly AssistantReplyPart[]; proposal?: ReplyProposal | undefined; sessions?: Sessions; onOpen: OnOpen;
}) {
  const split = splitProposal(parts, proposal), { before, said, request } = split;
  return <>{replyBlocks(before).map((block, index) => {
    switch (block.kind) {
      case "said": return <AssistantReply key={index}><SaidParts parts={block.parts} onOpen={onOpen} /></AssistantReply>;
      case "runs": return <AssistantReply key={index}>{startedTables(block.parts, sessions).map((table, at) => <AnswerTable key={at} table={table} onOpen={onOpen} />)}</AssistantReply>;
      case "answered": return block.attribution.kind === "assistant"
        ? <p key={index} className="reply-answered"><Check aria-hidden />{repliedYes(block.at)}</p> : null;
      default: return block satisfies never;
    }
  })}{proposal && (request !== undefined || said.length > 0) && <Approval split={split} proposal={proposal} sessions={sessions} onOpen={onOpen} />}</>;
}

type ReplyContext = Readonly<{ sessions: Sessions; currentOrigin: AssistantOrigin; onOpen: OnOpen }>;

function OriginNote({ label }: { label: string | undefined }) {
  return label === undefined ? null : <span className="hub-caption block" data-assistant-origin="">{label}</span>;
}

type ReplyProps = ReplyContext & { message: AssistantMessage };

const sameReply = (shown: ReplyProps, next: ReplyProps) => shown.message === next.message && shown.currentOrigin === next.currentOrigin && shown.onOpen === next.onOpen
  && startedRunIds(next.message).every(runId => shown.sessions.get(runId) === next.sessions.get(runId));

const Reply = memo(function Reply({ message, sessions, currentOrigin, onOpen }: ReplyProps) {
  const origin = <OriginNote label={originLabel(message.origin, currentOrigin)} />;
  if (message.code !== undefined) return message.code === "ASSISTANT_CANCELLED"
    ? <AssistantReply>{origin}<p role="status" className="reply-text reply-marked"><Ban aria-hidden />{message.text}</p></AssistantReply> : null;
  if (message.parts === undefined) return <>{origin}<AssistantText text={message.text} /></>;
  if (message.parts.length === 0) return null;
  return <>{origin}<AssistantReplyParts parts={message.parts} proposal={message.proposal} sessions={sessions} onOpen={onOpen} /></>;
}, sameReply);

const Asked = memo(function Asked({ asked, currentOrigin }: { asked: AssistantMessage; currentOrigin: AssistantOrigin }) {
  return <SentMessage files={asked.attachments}><OriginNote label={originLabel(asked.origin, currentOrigin)} />{asked.text}</SentMessage>;
});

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
    <Tooltip content={COPY_WORDS[state]}><button type="button" className="hub-icon" aria-label="Copy" onClick={() => { void copy(); }} onPointerLeave={reset} onBlur={reset}>
      {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}</button></Tooltip>
    <span role="status" className="hub-sr-only">{state === "idle" ? "" : COPY_WORDS[state]}</span>
  </div>;
}

export function AssistantTranscript({ messages, active, ...context }: ReplyContext & { messages: readonly AssistantMessage[]; active: boolean }) {
  const turns = turnViews(messages, new Date(systemClock.nowMs()));
  const copied = active ? undefined : lastAnswer(messages);
  return <>
    {turns.map(({ key, asked, startedAt, replies }) => <Fragment key={key}>
      {startedAt && <time className="hub-turn-time" dateTime={startedAt}>{turnTime(startedAt)}</time>}
      {asked && <Asked asked={asked} currentOrigin={context.currentOrigin} />}
      {replies.map(message => <Reply key={message.id} message={message} {...context} />)}
    </Fragment>)}
    {copied !== undefined && <CopyReply key={messages.at(-1)?.id} text={copied} />}
  </>;
}
