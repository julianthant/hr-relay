import { SkeletonText } from "../../shared/loading/loading.js";
import { Fragment, useState, type ReactNode } from "react";
import { Check, ImageOff } from "lucide-react";
import { Banner, FailureNotice, Table, TableDiffers, THead, TBody, TR, TH, TD, DateInput, Field, Input, Spinner } from "../../../ds/ui.js";
import type { DecisionOptionWire, RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { routeToSearch } from "../../../app/navigation/url-state.js";
import { formatTime } from "../../../lib/date-format.js";
import { DecisionCard, DecisionChoice, RunLink } from "./decision-card.js";
import { answeredOutcome, decisionAnswerValid, TYPED_ROW, useServedDraft, type LogDecision, type LogDecisionAnswer } from "./log-decision-model.js";
import type { LogDecisionCommand } from "./log-feed-model.js";
import { LogScreenshots } from "./log-screenshots.js";
import { PickTable, RosterComparisonTable } from "./pick-table.js";
import { UcpathFoundTransactions } from "./ucpath-found-transactions.js";
import "./log-presentation.css";
import "../../shared/codex-text.css";

export type DecisionAnswerHandler = (option: DecisionOptionWire, answer: LogDecisionAnswer) => void;

function optionInput(option: DecisionOptionWire, answer: LogDecisionAnswer, setAnswer: (answer: LogDecisionAnswer) => void,
  { disabled, comparison }: { disabled: boolean; comparison?: LogDecision["rosterComparison"] }) {
  const input = option.input;
  if (input === undefined) return null;
  switch (input.kind) {
    case "text": return <Field label={input.label} className="w-64 max-w-full"><Input value={answer.text ?? ""} disabled={disabled} placeholder={input.placeholder} onChange={event => setAnswer({ text: event.target.value })} /></Field>;
    case "date": return <DateInput label={input.label} value={answer.date ?? ""} disabled={disabled} onChange={date => setAnswer({ date })} />;
    case "candidate": {
      const pick = { table: input.table, disabled, chosen: answer.typed !== undefined ? TYPED_ROW : answer.candidate, text: answer.typed ?? "",
        onChoose: (id: string) => setAnswer(id === TYPED_ROW ? { typed: answer.typed ?? "" } : { candidate: id }), onText: (typed: string) => setAnswer({ typed }) };
      return comparison === undefined ? <PickTable {...pick} /> : <RosterComparisonTable {...pick} comparison={comparison} />;
    }
  }
}

type ComparedRow = Readonly<{ label: string; values: readonly [string, string]; differs: boolean }>;

function compare([left, right]: readonly [string, string], rows: readonly ComparedRow[], source?: string) {
  return <Table label={[`${left} and ${right} values`, source].filter(Boolean).join(", ")} kind="compare" on="panel" density="tight">
    <THead><TR><TH><span className="sr-only">Field</span></TH><TH>{left}</TH><TH>{right}</TH></TR></THead>
    <TBody>{rows.map(({ label, values, differs }, index) => <TR key={index}>
      <TH scope="row">{label}</TH>
      <TD data-label={left}>{values[0]}</TD>
      <TD data-label={right} tone={differs ? "attention" : undefined}>{differs ? <TableDiffers>{values[1]}</TableDiffers> : values[1]}</TD>
    </TR>)}</TBody>
  </Table>;
}

function recordedField({ label, value, outcome }: NonNullable<LogDecision["field"]>) {
  return <Table label="Recorded field" kind="compare" on="panel" density="tight">
    <THead><TR><TH>Field</TH><TH>Value</TH><TH>Result</TH></TR></THead>
    <TBody><TR>
      <TH scope="row">{label}</TH>
      <TD data-label="Value">{value}</TD>
      <TD data-label="Result">{outcome}</TD>
    </TR></TBody>
  </Table>;
}

type SpreadsheetDifferences = NonNullable<RunDecisionWire["spreadsheetDifferences"]>;

const spreadsheetDifferences = (groups: SpreadsheetDifferences) => groups.map(({ source, rows }, index) => <Fragment key={index}>
  {index > 0 && <p className="m-0 text-body text-ui-secondary">{source}</p>}
  {compare(["Run", "Spreadsheet"], rows.map(({ label, run, spreadsheet }) => ({ label, values: [run, spreadsheet || "Blank"], differs: true })), source)}
</Fragment>);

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

function decisionContext(decision: LogDecision, served?: RunDecisionWire) {
  const context = served?.context ?? served?.spreadsheetDifferences?.[0].source
  ?? ([decision.message, decision.caution ?? (decision.state === "failed" ? decision.footer : undefined)].filter(Boolean).join(" ") || undefined);
  if (!decision.findings) return context;
  const message = context?.replace(/\.$/u, "");
  return decision.attempt && decision.attempt > 1 ? [`Attempt ${decision.attempt}`, message].filter(Boolean).join(" · ") : message;
}

function recordedFacts({ state, lastCompleted, field }: LogDecision, fieldLabel?: string) {
  if (state === "failed") return field && recordedField(field);
  return <>
    {lastCompleted && <p className="log-last-completed"><Check aria-hidden className="size-3" />Last completed · {lastCompleted}</p>}
    {field && <div className="log-failed-field"><span>{fieldLabel ?? field.label}</span><strong>{field.value}</strong><span>{field.outcome}</span></div>}
  </>;
}

function decisionBody(decision: LogDecision, fieldLabel?: string, selected?: string, onSelect?: (text: string) => void) {
  const { comparison, served } = decision;
  return <>
    {decision.attemptedAction && decision.attemptedAction.toLowerCase() !== decision.title.toLowerCase() &&
      <p className="log-attempted">While trying to <strong>{decision.attemptedAction}</strong></p>}
    {recordedFacts(decision, fieldLabel)}
    {decision.findings && <UcpathFoundTransactions presentation={decision.findings} selected={selected} onSelect={onSelect} />}
    {served?.spreadsheetDifferences && spreadsheetDifferences(served.spreadsheetDifferences)}
    {comparison && compare(["Request", "UCPath"], comparison.map(({ label, expected, observed }) => (
      { label, values: [expected, observed], differs: expected !== observed })))}
    {decision.unavailableCapture && <div className="log-capture-unavailable"><ImageOff aria-hidden className="size-4" />{decision.unavailableCapture}</div>}
  </>;
}

const SELF_EXPLAINED_PICKS: ReadonlySet<RunDecisionWire["type"]> = new Set(["pick-row", "workbook-row"]);
const cardHead = (decision: LogDecision, served: RunDecisionWire, option: DecisionOptionWire | undefined) =>
  option?.input?.kind === "candidate" && SELF_EXPLAINED_PICKS.has(served.type) ? { heading: option.input.table.title } : { context: decisionContext(decision, served) };

function confirmLabel(choices: readonly DecisionOptionWire[], option: DecisionOptionWire | undefined, number?: string) {
  if (number) return number.length > 10 ? "Saved" : `Saved as ${number}`;
  return choices.length === 1 && option !== undefined && (option.input === undefined || option.input.kind === "text" || option.input.kind === "date") ? option.label : "Confirm";
}

function frame({ state, screenshots }: LogDecision, answeredKind: string | undefined, children: ReactNode) {
  const captures = screenshots && <LogScreenshots screenshots={screenshots} />;
  return <div className="flex min-w-0 flex-col gap-3" data-decision-state={state} data-answered={answeredKind}>
    {state !== "failed" && captures}
    {children}
    {state === "failed" && captures}
  </div>;
}

export function CommandNote({ command: { state, feedback }, className }: { command: LogDecisionCommand; className?: string }) {
  if (state === "pending") return <Banner className={className} icon={<Spinner />} title="Pending" />;
  if (state === "refused") return feedback === undefined ? null : <FailureNotice form="row" sentence={feedback} className={className} />;
  return feedback === undefined ? null : <Banner title={feedback} className={className} />;
}

const reveal = (node: HTMLDivElement | null): void => { node?.scrollIntoView({ block: "nearest" }); };

function revealOnOpen(node: HTMLDivElement | null) {
  if (!node) return;
  queueMicrotask(() => {
    const root = node.closest('[role="region"]');
    if (!root || !node.isConnected) return;
    const box = node.getBoundingClientRect();
    const view = root.getBoundingClientRect();
    if (box.top < view.top || box.bottom > view.bottom) reveal(node);
  });
}

function answerNote(command: LogDecisionCommand | undefined, openedRefused: boolean): ReactNode {
  if (command === undefined) return undefined;
  if (command.state !== "refused") return <div className="py-0.5"><CommandNote command={command} /></div>;
  return <div ref={openedRefused ? revealOnOpen : reveal} className="scroll-mb-12 basis-full"><CommandNote command={command} /></div>;
}

function findingsBusy(findings: LogDecision["findings"]) {
  return findings?.state === "checking" || findings?.state === "loading";
}

function transactionInput(findings: LogDecision["findings"], command: LogDecisionCommand | undefined, onAnswer: DecisionAnswerHandler | undefined,
  [choices, option, answer, , setAnswer]: ReturnType<typeof useServedDraft>) {
  const pending = findings !== undefined && command?.state === "pending";
  const disabled = onAnswer === undefined || pending || findingsBusy(findings);
  const saved = findings !== undefined && option?.id === "saved" && option.input?.kind === "text";
  const number = saved ? answer.text?.trim() : undefined;
  const pick = saved && !disabled && choices.some(choice => choice.id === "check-again") ? (text: string) => setAnswer({}, text) : undefined;
  return { disabled, number, pick, pending };
}

function answerChoice(label: string | undefined, disabled: boolean, [choices, option, , select]: ReturnType<typeof useServedDraft>, findings: LogDecision["findings"]) {
  if (!label || choices.length === 0 || choices.length === 1 && option !== undefined) return null;
  return <DecisionChoice label={label} selected={option} disabled={disabled} onChange={disabled && findings ? undefined : select}
    options={choices.map(candidate => ({ value: candidate.id, label: candidate.label, description: candidate.hint }))} />;
}

function ServedDecision({ decision, served, draftKey, command, onAnswer, onCancel }: {
  draftKey: string; decision: LogDecision; served: RunDecisionWire; command?: LogDecisionCommand; onAnswer?: DecisionAnswerHandler; onCancel?: () => void }) {
  const draft = useServedDraft(served, draftKey, decision);
  const [choices, option, answer, , setAnswer] = draft;
  const [openedRefused] = useState(command?.state === "refused");
  const { disabled, number, pick, pending } = transactionInput(decision.findings, command, onAnswer, draft);
  const valid = option !== undefined && decisionAnswerValid(option, answer);
  const label = confirmLabel(choices, option, valid ? number : undefined);
  return frame(decision, undefined,
    <DecisionCard title={decision.title} {...cardHead(decision, served, option)} failed={decision.state === "failed"}
      confirm={{ none: option === undefined && decision.state === "failed", label, transaction: decision.findings !== undefined, pending, disabled: disabled || !valid,
        extra: pending ? undefined : answerNote(command, openedRefused) }}
      onConfirm={() => { if (option !== undefined && valid) onAnswer?.(option, answer); }} onCancel={onCancel}>
      {served.earlierRun && earlierRunLink(served.earlierRun)}
      {decisionBody(decision, undefined, number, pick)}
      {answerChoice(served.choiceLabel, disabled, draft, decision.findings)}
      {option !== undefined && optionInput(option, answer, setAnswer, { disabled, comparison: decision.rosterComparison })}
    </DecisionCard>);
}

function answeredDecision(decision: LogDecision, answered: NonNullable<LogDecision["answered"]>) {
  const line = answeredLine({ ...decision, answered });
  const fieldLabel = decision.field?.label === "Approving employee" ? (line.kind === "rejected" ? "Rejected" : "Approved") : undefined;
  return frame(decision, line.kind,
    <DecisionCard title={decision.title} context={decisionContext(decision, decision.served)} failed={decision.state === "failed"} answered={line}>
      {decisionBody(decision, fieldLabel)}
    </DecisionCard>);
}

function previewDecision(decision: LogDecision) {
  const context = decision.served ? decisionContext(decision, decision.served) : [decision.message, decision.caution, decision.footer].filter(Boolean).join(" ") || undefined;
  return frame(decision, undefined,
    <DecisionCard title={decision.title} context={context} failed={decision.state === "failed"} preview>
      {decision.served?.earlierRun && earlierRunLink(decision.served.earlierRun)}
      {decision.state === "loading" ? <div className="flex flex-col gap-2.5" role="status" aria-label={decision.title}><SkeletonText className="w-4/5 text-body" /><SkeletonText className="w-3/5 text-body" /></div> : decisionBody(decision)}
    </DecisionCard>);
}

export function LogDecisionBlock({ decision, command, onAnswer, onCancel }: { decision: LogDecision; command?: LogDecisionCommand; onAnswer?: DecisionAnswerHandler; onCancel?: () => void }) {
  if (decision.answered) return answeredDecision(decision, decision.answered);
  if (decision.served && !decision.preview) {
    const draftKey = decision.findings && decision.writeKey ? decision.writeKey : JSON.stringify([decision.writeKey, decision.served, decision.rosterComparison?.revision]);
    return <ServedDecision key={draftKey + (decision.checkId ?? "")} draftKey={draftKey} decision={decision}
      served={decision.served} command={command} onAnswer={onAnswer} onCancel={onCancel} />;
  }
  return previewDecision(decision);
}
