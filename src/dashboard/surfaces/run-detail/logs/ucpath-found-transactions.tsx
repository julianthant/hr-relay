import { useState, type ReactNode } from "react";
import { Button, FailureNotice, Field, Input, Table, TableMark, TableScroll, TableStatus, THead, TBody, TR, TH, TD } from "../../../ds/ui.js";
import { DecisionCard } from "./decision-card.js";
import type { FoundUcpathTransaction, UcpathFoundDecision, UcpathFoundPresentation } from "./ucpath-found-model.js";

type FoundPresentation = Extract<UcpathFoundPresentation, { state: "found" }>;

const exactVerified = (candidate: FoundUcpathTransaction) => candidate.match === "exact" && candidate.detailVerified;
const isAbsent = (found: FoundPresentation | undefined) => found?.complete === true && found.authoritative && found.rows.every(candidate => candidate.match === "different" && candidate.detailVerified);
const isUncertain = (found: FoundPresentation) => (!found.complete || !found.authoritative || found.rows.some(candidate => candidate.match === "ambiguous" || !candidate.detailVerified));
const matchLabel = (candidate: FoundUcpathTransaction): ReactNode => exactVerified(candidate) ? <TableStatus status="verifiedDone">Exact</TableStatus> : candidate.match === "different" ? "Different action" : candidate.detailVerified ? "Possible" : "Detail unverified";

const foundRow = (candidate: FoundUcpathTransaction, checked: boolean, disabled: boolean, onSelect: () => void) => <TR key={candidate.transactionNumber} selected={checked}>
  <TableMark className="ds-table-held"><input type="radio" name="found-transaction" aria-label={`Select transaction ${candidate.transactionNumber}`} checked={checked} disabled={disabled} onChange={onSelect} /></TableMark>
  <TH scope="row" className="ds-table-held">{candidate.transactionNumber}</TH>
  <TD className="tabular-nums">{candidate.person}<span className="block text-body text-ui-muted">{candidate.employeeId}</span></TD>
  <TD>{candidate.transactionType}<span className="block whitespace-nowrap text-body text-ui-muted">Effective {candidate.effectiveDate}</span></TD>
  <TD className="whitespace-nowrap tabular-nums">{candidate.submittedAt}</TD>
  <TD>{matchLabel(candidate)}</TD>
</TR>;

const foundDetails = (found: FoundPresentation, selected: string, readOnly: boolean, onSelect: (transactionNumber: string) => void) => <>
  {!found.authoritative && <FailureNotice form="row" sentence="Could not verify the list" />}
  {!found.complete && <span className="text-caption text-ui-muted">Partial list</span>}
  {found.rows.length === 0
    ? <p className="m-0 text-body text-ui-secondary">{isAbsent(found) ? "No matching transactions" : "No matches confirmed yet"}</p>
    : <TableScroll on="panel" region="Transactions found in UCPath" className="[--table-hold:104px]">
    <Table label="Transactions found in UCPath" on="panel" density="tight" className="w-max min-w-full">
    <THead><TR>
      <TH className="ds-table-mark ds-table-held"><span className="sr-only">Select</span></TH><TH className="ds-table-held">Transaction</TH>
      <TH>Person</TH><TH>Action</TH><TH>Submitted</TH><TH>Match</TH></TR></THead>
    <TBody>{found.rows.map(candidate => foundRow(candidate, selected === candidate.transactionNumber,
      !found.authoritative || candidate.match !== "exact" || !candidate.detailVerified || readOnly, () => onSelect(candidate.transactionNumber)))}</TBody>
  </Table></TableScroll>}
</>;

function submittedRow(found: FoundPresentation | undefined, selected: string): FoundUcpathTransaction | undefined {
  const row = found?.rows.find(candidate => candidate.transactionNumber === selected);
  return found?.authoritative === true && row?.match === "exact" && row.detailVerified ? row : undefined;
}

function lookupDecision(transaction: string): UcpathFoundDecision {
  const transactionNumber = transaction.trim();
  return transactionNumber ? { kind: "check-again", transactionNumber } : { kind: "check-again" };
}

export function UcpathFoundTransactions({ attemptLabel, presentation, onDecision }: {
  attemptLabel: string;
  presentation: UcpathFoundPresentation;
  onDecision?: (decision: UcpathFoundDecision) => void;
}) {
  const [selected, setSelected] = useState("");
  const [transaction, setTransaction] = useState("");
  const found = presentation.state === "found" ? presentation : undefined;
  const row = submittedRow(found, selected);
  const busy = presentation.state === "checking" || presentation.state === "loading";
  const locked = busy || !onDecision;
  const checkAgain = () => onDecision?.(lookupDecision(transaction));
  return <div className="flex min-w-0 flex-col gap-3" aria-label="UCPath found transactions">
    <DecisionCard title="Did UCPath receive the submission?" context={`${attemptLabel} · Relay won’t resubmit`}
      confirm={{ label: row ? `Submitted as ${row.transactionNumber}` : "Submitted", disabled: !row || locked,
        extra: <>
          <Button type="button" variant="secondary" disabled={!isAbsent(found) || locked} onClick={() => onDecision?.({ kind: "not-submitted" })}>Not submitted</Button>
          <Button type="button" variant="secondary" disabled={locked} onClick={checkAgain}>Check again</Button>
        </> }}
      onConfirm={() => { if (row) onDecision?.({ kind: "submitted", transactionNumber: row.transactionNumber }); }}>
      {busy && <p role="status" className="m-0 text-body text-ui-secondary">{presentation.state === "loading" ? "Reading transactions" : "Checking again"}</p>}
      {presentation.state === "unavailable" && <FailureNotice form="row" sentence="Could not confirm submission" />}
      {found && foundDetails(found, selected, !onDecision, setSelected)}
      {(!found || isUncertain(found) || !found.rows.some(exactVerified)) && <div className="flex items-end gap-2">
        <Field label="Transaction number"><Input aria-label="Exact transaction number" value={transaction} disabled={locked} onChange={event => setTransaction(event.target.value)} /></Field>
        <Button variant="secondary" disabled={locked || !transaction.trim()} onClick={checkAgain}>Look up</Button>
      </div>}
    </DecisionCard>
  </div>;
}
