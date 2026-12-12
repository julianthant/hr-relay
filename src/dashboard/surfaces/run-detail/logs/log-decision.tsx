import { SkeletonText } from "../../shared/loading/loading.js";
import type { ReactNode } from "react";
import { Check, ImageOff } from "lucide-react";
import { Table, THead, TBody, TR, TH, TD, DateInput, Field, Input } from "../../../ds/ui.js";
import type { DecisionOptionWire, RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { routeToSearch } from "../../../app/navigation/url-state.js";
import { formatTime } from "../../../lib/date-format.js";
import { DecisionCard, DecisionChoice } from "./decision-card.js";
import { answeredOutcome, decisionAnswerValid, TYPED_ROW, useServedDraft, type LogDecision, type LogDecisionAnswer } from "./log-decision-model.js";
import { LogScreenshots } from "./log-screenshots.js";
import { PickTable } from "./pick-table.js";
import "./log-presentation.css";
import "../../shared/codex-text.css";

export type DecisionAnswerHandler = (option: DecisionOptionWire, answer: LogDecisionAnswer) => void;

function OptionInput({ option, answer, setAnswer, disabled }: { option: DecisionOptionWire; answer: LogDecisionAnswer; setAnswer: (answer: LogDecisionAnswer) => void; disabled: boolean }) {
  const input = option.input;
  if (input === undefined) return null;
  switch (input.kind) {
    case "text": return <Field label={input.label} className="w-64 max-w-full"><Input value={answer.text ?? ""} disabled={disabled} placeholder={input.placeholder} onChange={event => setAnswer({ text: event.target.value })} /></Field>;
    case "date": return <DateInput label={input.label} value={answer.date ?? ""} disabled={disabled} onChange={date => setAnswer({ date })} />;
    case "candidate": return <PickTable table={input.table} disabled={disabled} chosen={answer.typed !== undefined ? TYPED_ROW : answer.candidate} text={answer.typed ?? ""}
      onChoose={id => setAnswer(id === TYPED_ROW ? { typed: answer.typed ?? "" } : { candidate: id })} onText={typed => setAnswer({ typed })} />;
  }
}

function Compare({ rows }: { rows: NonNullable<LogDecision["comparison"]> }) {
  return <Table label="Request and UCPath values" className="log-compare">
    <THead><TR><TH><span className="sr-only">Field</span></TH><TH className="text-caption font-normal normal-case">Request</TH><TH align="right" className="text-caption font-normal normal-case">UCPath</TH></TR></THead>
    <TBody>{rows.map(row => <TR key={row.label}><TH scope="row" className="border-b-0 text-left text-body font-medium normal-case text-ui-primary">{row.label}</TH><TD className="tabular-nums" data-label="Request">{row.expected}</TD>
      <TD align="right" data-label="UCPath" className={row.expected === row.observed ? "tabular-nums" : "tabular-nums font-semibold text-ui-warning"}>{row.observed}{row.expected !== row.observed && <span className="sr-only"> (differs)</span>}</TD></TR>)}</TBody>
  </Table>;
}

const answeredLine = (decision: LogDecision & { answered: NonNullable<LogDecision["answered"]> }) => {
  const { at, actor, evidence } = decision.answered;
  return { ...answeredOutcome(decision), time: formatTime(at),
    by: actor.kind === "person" ? actor.name : `assistant on behalf of ${actor.onBehalfOf.name}`,
    evidenceHref: evidence && routeToSearch({ day: evidence.day, run: evidence.runId, section: "logs", start: false }),
  };
};

const decisionContext = (decision: LogDecision, served?: RunDecisionWire) => served?.context ?? ([decision.message, decision.caution ?? (decision.state === "failed" ? decision.footer : undefined)].filter(Boolean).join(" ") || undefined);

function DecisionBody({ decision, fieldLabel }: { decision: LogDecision; fieldLabel?: string }) {
  const strip = decision.served?.strip ?? decision.field;
  return <>
    {decision.attemptedAction && <p className="log-attempted">While trying to <strong>{decision.attemptedAction}</strong></p>}
    {decision.lastCompleted && <p className="log-last-completed"><Check aria-hidden className="size-3" />Last completed · {decision.lastCompleted}</p>}
    {strip && <div className="log-failed-field"><span>{fieldLabel ?? strip.label}</span><strong>{strip.value}</strong><span>{strip.outcome}</span></div>}
    {decision.comparison && <Compare rows={decision.comparison} />}
    {decision.unavailableCapture && <div className="log-capture-unavailable"><ImageOff aria-hidden className="size-4" />{decision.unavailableCapture}</div>}
  </>;
}

const decisionHeader = (decision: LogDecision) => ({ tone: decision.state === "failed" ? "danger" as const : undefined, badge: decision.state === "held" ? "Held" : undefined });

const confirmLabel = (choices: readonly DecisionOptionWire[], option: DecisionOptionWire | undefined) =>
  choices.length === 1 && option !== undefined && (option.input === undefined || option.input.kind === "text" || option.input.kind === "date") ? option.label : "Confirm";

function DecisionFrame({ decision, answeredKind, children }: { decision: LogDecision; answeredKind?: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-3" data-decision-state={decision.state} data-answered={answeredKind}>
    {decision.screenshots && <LogScreenshots screenshots={decision.screenshots} />}
    {children}
  </div>;
}

function ServedDecision({ decision, served, onAnswer, onCancel }: { decision: LogDecision; served: RunDecisionWire; onAnswer?: DecisionAnswerHandler; onCancel?: () => void }) {
  const { choices, option, answer, select, setAnswer } = useServedDraft(served);
  const disabled = onAnswer === undefined;
  const valid = option !== undefined && decisionAnswerValid(option, answer);
  return <DecisionFrame decision={decision}>
    <DecisionCard title={decision.title} context={decisionContext(decision, served)} header={decisionHeader(decision)} inline={option?.input?.kind === "candidate"}
      confirm={{ none: option === undefined && decision.state === "failed", label: confirmLabel(choices, option), disabled: disabled || !valid }}
      onConfirm={() => { if (option !== undefined && valid) onAnswer?.(option, answer); }} onCancel={onCancel}>
      <DecisionBody decision={decision} />
      {choices.length > 1 && option !== undefined && served.choiceLabel !== undefined && <DecisionChoice label={served.choiceLabel} value={option.id} disabled={disabled} onChange={select}
        options={choices.map(candidate => ({ value: candidate.id, label: candidate.label, hint: candidate.hint }))} />}
      {option !== undefined && <OptionInput option={option} answer={answer} disabled={disabled} setAnswer={setAnswer} />}
    </DecisionCard>
  </DecisionFrame>;
}

function AnsweredDecision({ decision, answered }: { decision: LogDecision; answered: NonNullable<LogDecision["answered"]> }) {
  const line = answeredLine({ ...decision, answered });
  const fieldLabel = decision.field?.label === "Approving employee" ? (line.kind === "rejected" ? "Rejected" : "Approved") : undefined;
  return <DecisionFrame decision={decision} answeredKind={line.kind}>
    <DecisionCard title={decision.title} context={decisionContext(decision, decision.served)} header={decisionHeader(decision)} answered={line}>
      <DecisionBody decision={decision} fieldLabel={fieldLabel} />
    </DecisionCard>
  </DecisionFrame>;
}

function PreviewDecision({ decision }: { decision: LogDecision }) {
  const context = [decision.message, decision.caution, decision.footer].filter(Boolean).join(" ") || undefined;
  return <DecisionFrame decision={decision}>
    <DecisionCard title={decision.title} context={context} header={decisionHeader(decision)} preview>
      {decision.state === "loading" ? <div className="flex flex-col gap-2.5" role="status" aria-label={decision.title}><SkeletonText className="w-4/5 text-body" /><SkeletonText className="w-3/5 text-body" /></div> : <DecisionBody decision={decision} />}
    </DecisionCard>
  </DecisionFrame>;
}

export function LogDecisionBlock({ decision, onAnswer, onCancel }: { decision: LogDecision; onAnswer?: DecisionAnswerHandler; onCancel?: () => void }) {
  if (decision.answered) return <AnsweredDecision decision={decision} answered={decision.answered} />;
  if (decision.served) return <ServedDecision key={JSON.stringify(decision.served)} decision={decision} served={decision.served} onAnswer={onAnswer} onCancel={onCancel} />;
  return <PreviewDecision decision={decision} />;
}
