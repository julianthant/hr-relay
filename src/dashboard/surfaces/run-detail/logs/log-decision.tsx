import { SkeletonText } from "../../shared/loading/loading.js";
import { useContext, useState, type ReactNode } from "react";
import { Check, ImageOff, RotateCcw } from "lucide-react";
import { Banner, FailureNotice, Table, THead, TBody, TR, TH, TD, DateInput, Field, Input, Spinner } from "../../../ds/ui.js";
import type { DecisionOptionWire, RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { routeToSearch } from "../../../app/navigation/url-state.js";
import { formatTime } from "../../../lib/date-format.js";
import { DecisionCard, DecisionChoice, RunLink } from "./decision-card.js";
import { answeredOutcome, decisionAnswerValid, TYPED_ROW, useServedDraft, type LogDecision, type LogDecisionAnswer } from "./log-decision-model.js";
import { LogActionButton } from "./log-action-button.js";
import type { LogDecisionCommand } from "./log-feed-model.js";
import { LogHeaderCompact } from "./log-header-compact.js";
import { LogScreenshots } from "./log-screenshots.js";
import { PickTable } from "./pick-table.js";
import "./log-presentation.css";
import "../../shared/codex-text.css";

export type DecisionAnswerHandler = (option: DecisionOptionWire, answer: LogDecisionAnswer) => void;

function optionInput(option: DecisionOptionWire, answer: LogDecisionAnswer, setAnswer: (answer: LogDecisionAnswer) => void, disabled: boolean) {
  const input = option.input;
  if (input === undefined) return null;
  switch (input.kind) {
    case "text": return <Field label={input.label} className="w-64 max-w-full"><Input value={answer.text ?? ""} disabled={disabled} placeholder={input.placeholder} onChange={event => setAnswer({ text: event.target.value })} /></Field>;
    case "date": return <DateInput label={input.label} value={answer.date ?? ""} disabled={disabled} onChange={date => setAnswer({ date })} />;
    case "candidate": return <PickTable table={input.table} disabled={disabled} chosen={answer.typed !== undefined ? TYPED_ROW : answer.candidate} text={answer.typed ?? ""}
      onChoose={id => setAnswer(id === TYPED_ROW ? { typed: answer.typed ?? "" } : { candidate: id })} onText={typed => setAnswer({ typed })} />;
  }
}

const compare = (rows: NonNullable<LogDecision["comparison"]>) => <Table label="Request and UCPath values" className="log-compare">
    <THead><TR><TH><span className="sr-only">Field</span></TH><TH className="text-caption font-normal normal-case">Request</TH><TH align="right" className="text-caption font-normal normal-case">UCPath</TH></TR></THead>
    <TBody>{rows.map(row => <TR key={row.label}><TH scope="row" className="border-b-0 text-left text-body font-medium normal-case text-ui-primary">{row.label}</TH><TD className="tabular-nums" data-label="Request">{row.expected}</TD>
      <TD align="right" data-label="UCPath" className={row.expected === row.observed ? "tabular-nums" : "tabular-nums font-semibold text-ui-warning"}>{row.observed}{row.expected !== row.observed && <span className="sr-only"> (differs)</span>}</TD></TR>)}</TBody>
</Table>;

type RunTarget = NonNullable<RunDecisionWire["earlierRun"]>;

const runHref = ({ day, runId }: RunTarget) => routeToSearch({ day, run: runId, section: "logs", start: false });

const earlierRunLink = (earlier: RunTarget) => <p className="m-0 text-body"><RunLink href={runHref(earlier)} label="Open the earlier run" /></p>;

const answeredLine = (decision: LogDecision & { answered: NonNullable<LogDecision["answered"]> }) => {
  const { at, actor, evidence } = decision.answered;
  return { ...answeredOutcome(decision), time: formatTime(at),
    by: actor.kind === "person" ? actor.name : actor.onBehalfOf.name === undefined ? "assistant" : `assistant on behalf of ${actor.onBehalfOf.name}`,
    evidenceHref: evidence && runHref(evidence),
  };
};

const decisionContext = (decision: LogDecision, served?: RunDecisionWire) => served?.context ?? ([decision.message, decision.caution ?? (decision.state === "failed" ? decision.footer : undefined)].filter(Boolean).join(" ") || undefined);

function decisionBody(decision: LogDecision, fieldLabel?: string) {
  const strip = decision.served?.strip ?? decision.field;
  return <>
    {decision.attemptedAction && <p className="log-attempted">While trying to <strong>{decision.attemptedAction}</strong></p>}
    {decision.lastCompleted && <p className="log-last-completed"><Check aria-hidden className="size-3" />Last completed · {decision.lastCompleted}</p>}
    {strip && <div className="log-failed-field"><span>{fieldLabel ?? strip.label}</span><strong>{strip.value}</strong><span>{strip.outcome}</span></div>}
    {decision.comparison && compare(decision.comparison)}
    {decision.unavailableCapture && <div className="log-capture-unavailable"><ImageOff aria-hidden className="size-4" />{decision.unavailableCapture}</div>}
  </>;
}

const confirmLabel = (choices: readonly DecisionOptionWire[], option: DecisionOptionWire | undefined) =>
  choices.length === 1 && option !== undefined && (option.input === undefined || option.input.kind === "text" || option.input.kind === "date") ? option.label : "Confirm";

const frame = (decision: LogDecision, answeredKind: string | undefined, children: ReactNode) => <div className="flex min-w-0 flex-col gap-3" data-decision-state={decision.state} data-answered={answeredKind}>
  {decision.state !== "failed" && decision.screenshots && <LogScreenshots screenshots={decision.screenshots} />}
  {children}
  {decision.state === "failed" && decision.screenshots && <LogScreenshots screenshots={decision.screenshots} />}
</div>;

export function CommandNote({ command: { state, feedback, replay }, className }: { command: LogDecisionCommand; className?: string }) {
  const compact = useContext(LogHeaderCompact);
  if (state === "pending") return <Banner className={className} icon={<Spinner />} title="Pending" />;
  if (state === "refused") return feedback === undefined ? null : <FailureNotice sentence={feedback} className={className} />;
  if (state === "settled") return <Banner tone="success" title={feedback} className={className} />;
  return <Banner tone="warning" title={feedback} className={className}
    action={replay && <LogActionButton label="Replay exact decision" size="sm" variant="link" icon={compact && <RotateCcw aria-hidden className="size-4" />} onClick={replay} />} />;
}

const reveal = (node: HTMLDivElement | null): void => { node?.scrollIntoView({ block: "nearest" }); };

function answerNote(command: LogDecisionCommand | undefined, openedRefused: boolean): ReactNode {
  if (command === undefined) return undefined;
  if (command.state !== "refused") return <CommandNote command={command} className="py-0.5" />;
  return <div ref={openedRefused ? undefined : reveal} className="scroll-mb-12 basis-full"><CommandNote command={command} /></div>;
}

function ServedDecision({ decision, served, command, onAnswer, onCancel }: {
  decision: LogDecision; served: RunDecisionWire; command?: LogDecisionCommand; onAnswer?: DecisionAnswerHandler; onCancel?: () => void }) {
  const [choices, option, answer, select, setAnswer] = useServedDraft(served);
  const [openedRefused] = useState(command?.state === "refused");
  const disabled = onAnswer === undefined;
  const valid = option !== undefined && decisionAnswerValid(option, answer);
  return frame(decision, undefined,
    <DecisionCard title={decision.title} context={decisionContext(decision, served)} state={decision.state} inline={option?.input?.kind === "candidate"}
      confirm={{ none: option === undefined && decision.state === "failed", label: confirmLabel(choices, option), disabled: disabled || !valid,
        extra: answerNote(command, openedRefused) }}
      onConfirm={() => { if (option !== undefined && valid) onAnswer?.(option, answer); }} onCancel={onCancel}>
      {served.earlierRun && earlierRunLink(served.earlierRun)}
      {decisionBody(decision)}
      {choices.length > 0 && (choices.length > 1 || option === undefined) && served.choiceLabel !== undefined && <DecisionChoice
        label={served.choiceLabel} value={option?.id} disabled={disabled} onChange={select}
        options={choices.map(candidate => ({ value: candidate.id, label: candidate.label, hint: candidate.hint }))} />}
      {option !== undefined && optionInput(option, answer, setAnswer, disabled)}
    </DecisionCard>);
}

function answeredDecision(decision: LogDecision, answered: NonNullable<LogDecision["answered"]>) {
  const line = answeredLine({ ...decision, answered });
  const fieldLabel = decision.field?.label === "Approving employee" ? (line.kind === "rejected" ? "Rejected" : "Approved") : undefined;
  return frame(decision, line.kind,
    <DecisionCard title={decision.title} context={decisionContext(decision, decision.served)} state={decision.state} answered={line}>
      {decisionBody(decision, fieldLabel)}
    </DecisionCard>);
}

function previewDecision(decision: LogDecision) {
  const context = [decision.message, decision.caution, decision.footer].filter(Boolean).join(" ") || undefined;
  return frame(decision, undefined,
    <DecisionCard title={decision.title} context={context} state={decision.state} preview>
      {decision.state === "loading" ? <div className="flex flex-col gap-2.5" role="status" aria-label={decision.title}><SkeletonText className="w-4/5 text-body" /><SkeletonText className="w-3/5 text-body" /></div> : decisionBody(decision)}
    </DecisionCard>);
}

export function LogDecisionBlock({ decision, command, onAnswer, onCancel }: { decision: LogDecision; command?: LogDecisionCommand; onAnswer?: DecisionAnswerHandler; onCancel?: () => void }) {
  if (decision.answered) return answeredDecision(decision, decision.answered);
  if (decision.served) return <ServedDecision key={JSON.stringify(decision.served)} decision={decision} served={decision.served} command={command} onAnswer={onAnswer} onCancel={onCancel} />;
  return previewDecision(decision);
}
