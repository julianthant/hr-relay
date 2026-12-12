import { useState, type ReactNode } from "react";
import { Badge, Button, Field, Input, Table, THead, TBody, TR, TH, TD } from "../../../ds/ui.js";
import { DecisionCard } from "./decision-card.js";
import type { FoundUcpathTransaction, UcpathFoundDecision, UcpathFoundPresentation } from "./ucpath-found-model.js";

type FoundPresentation = Extract<UcpathFoundPresentation, { state: "found" }>;

const exactVerified = (candidate: FoundUcpathTransaction) => candidate.match === "exact" && candidate.detailVerified;
const isAbsent = (found: FoundPresentation | undefined) => found?.complete === true && found.authoritative && found.rows.every(candidate => candidate.match === "different" && candidate.detailVerified);
const isUncertain = (found: FoundPresentation | undefined) => found !== undefined && (!found.complete || !found.authoritative || found.rows.some(candidate => candidate.match === "ambiguous" || !candidate.detailVerified));
const uncertainMessage = (found: FoundPresentation) => !found.complete ? "The list is incomplete. Check again or look up a transaction." : !found.authoritative ? "The list is unverified. Check again." : "These transactions need verification. Check again or look up a transaction.";
const emptyMessage = (found: FoundPresentation) => found.complete && found.authoritative ? "No matching transactions in the complete, authoritative list." : "No transactions loaded; absence is not established.";
const matchLabel = (candidate: FoundUcpathTransaction): ReactNode => exactVerified(candidate) ? <Badge tone="success">Exact</Badge> : candidate.match === "different" ? "Different action" : candidate.detailVerified ? "Possible" : "Detail unverified";

function FoundRow({ candidate, checked, disabled, onSelect }: { candidate: FoundUcpathTransaction; checked: boolean; disabled: boolean; onSelect: () => void }) {
  return <TR>
    <TD><input type="radio" name="found-transaction" aria-label={`Select transaction ${candidate.transactionNumber}`} checked={checked} disabled={disabled} onChange={onSelect} /></TD>
    <TD className="tabular-nums">{candidate.transactionNumber}</TD><TD className="tabular-nums">{candidate.person}<span className="block text-caption text-ui-muted">{candidate.employeeId}</span></TD><TD>{candidate.transactionType}<span className="block text-caption text-ui-muted">Effective {candidate.effectiveDate}</span></TD><TD className="tabular-nums">{candidate.submittedAt}</TD><TD>{matchLabel(candidate)}</TD>
  </TR>;
}

function FoundDetails({ found, uncertain, selected, readOnly, onSelect }: { found: FoundPresentation; uncertain: boolean; selected: string; readOnly: boolean; onSelect: (transactionNumber: string) => void }) {
  return <>
    <div className="flex items-center justify-between gap-4"><h4 className="m-0 text-control font-semibold">Found in UCPath</h4><span className="text-caption text-ui-muted">{found.complete ? "Complete list" : "Partial list"}{!found.authoritative && " · authority unverified"}</span></div>
    {uncertain && <p className="m-0 text-body text-ui-warning">{uncertainMessage(found)}</p>}
    <Table label="Transactions found in UCPath"><THead><TR><TH><span className="sr-only">Select</span></TH><TH>Transaction</TH><TH>Person</TH><TH>Action</TH><TH>Submitted</TH><TH>Match</TH></TR></THead><TBody>{found.rows.map(candidate => <FoundRow key={candidate.transactionNumber} candidate={candidate} checked={selected === candidate.transactionNumber}
      disabled={!found.authoritative || candidate.match !== "exact" || !candidate.detailVerified || readOnly} onSelect={() => onSelect(candidate.transactionNumber)} />)}</TBody></Table>
    {found.rows.length === 0 && <p className="m-0 text-body text-ui-secondary">{emptyMessage(found)}</p>}
  </>;
}

function FoundStatus({ presentation, busy }: { presentation: UcpathFoundPresentation; busy: boolean }) {
  return <>
    {busy && <p role="status" className="m-0 text-body text-ui-secondary">{presentation.state === "loading" ? "Reading transactions" : "Checking again"}</p>}
    {presentation.state === "unavailable" && <p className="m-0 text-body text-ui-secondary">Confirmation couldn’t be read. Check again.</p>}
  </>;
}

function LookupForm({ locked, transaction, onChange, onLookup }: { locked: boolean; transaction: string; onChange: (value: string) => void; onLookup: () => void }) {
  return <div className="flex items-end gap-2"><Field label="Know the transaction number?"><Input aria-label="Exact transaction number" value={transaction} disabled={locked} onChange={event => onChange(event.target.value)} /></Field><Button variant="secondary" disabled={locked || !transaction.trim()} onClick={onLookup}>Look up</Button></div>;
}

function FoundExtraActions({ absent, locked, onNotSubmitted, onCheckAgain }: { absent: boolean; locked: boolean; onNotSubmitted: () => void; onCheckAgain: () => void }) {
  return <>
    <Button type="button" variant="secondary" disabled={!absent || locked} onClick={() => { if (absent) onNotSubmitted(); }}>Not submitted</Button>
    <Button type="button" variant="secondary" disabled={locked} onClick={onCheckAgain}>Check again</Button>
  </>;
}

function submittedRow(found: FoundPresentation | undefined, selected: string): FoundUcpathTransaction | undefined {
  const row = found?.rows.find(candidate => candidate.transactionNumber === selected);
  return found?.authoritative === true && row?.match === "exact" && row.detailVerified ? row : undefined;
}

function lookupDecision(transaction: string): UcpathFoundDecision {
  const transactionNumber = transaction.trim();
  return transactionNumber ? { kind: "check-again", transactionNumber } : { kind: "check-again" };
}

const isBusy = (presentation: UcpathFoundPresentation) => presentation.state === "checking" || presentation.state === "loading";
const needsLookup = (found: FoundPresentation | undefined, uncertain: boolean) => !found || uncertain || !found.rows.some(exactVerified);

export function UcpathFoundTransactions({ attemptLabel, presentation, onDecision }: {
  attemptLabel: string;
  presentation: UcpathFoundPresentation;
  onDecision?: (decision: UcpathFoundDecision) => void;
}) {
  const [selected, setSelected] = useState("");
  const [transaction, setTransaction] = useState("");
  const found = presentation.state === "found" ? presentation : undefined;
  const row = submittedRow(found, selected);
  const absent = isAbsent(found);
  const uncertain = isUncertain(found);
  const busy = isBusy(presentation);
  const locked = busy || !onDecision;
  const checkAgain = () => onDecision?.(lookupDecision(transaction));
  return <div className="flex min-w-0 flex-col gap-3" aria-label="UCPath found transactions">
    <DecisionCard title="Did this submit reach UCPath?" context={`${attemptLabel}. Relay won’t submit it again.`}
      confirm={{ label: row ? `Submitted as ${row.transactionNumber}` : "Submitted", disabled: !row || locked,
        extra: <FoundExtraActions absent={absent} locked={locked} onNotSubmitted={() => onDecision?.({ kind: "not-submitted" })} onCheckAgain={checkAgain} /> }}
      onConfirm={() => { if (row) onDecision?.({ kind: "submitted", transactionNumber: row.transactionNumber }); }}>
      <FoundStatus presentation={presentation} busy={busy} />
      {found && <FoundDetails found={found} uncertain={uncertain} selected={selected} readOnly={!onDecision} onSelect={setSelected} />}
      {needsLookup(found, uncertain) && <LookupForm locked={locked} transaction={transaction} onChange={setTransaction} onLookup={checkAgain} />}
    </DecisionCard>
  </div>;
}
