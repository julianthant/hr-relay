import type { ReactNode } from "react";
import { FailureNotice, Table, TableMark, TableScroll, TableStatus, THead, TBody, TR, TH, TD } from "../../../ds/ui.js";
import type { FoundUcpathTransaction, UcpathFoundPresentation } from "./ucpath-found-model.js";

type FoundPresentation = Extract<UcpathFoundPresentation, { state: "found" }>;

const exactVerified = (candidate: FoundUcpathTransaction) => candidate.match === "exact" && candidate.detailVerified;
const isAbsent = (found: FoundPresentation) => found.complete && found.authoritative && found.rows.every(candidate => candidate.match === "different" && candidate.detailVerified);
const isUncertain = (found: FoundPresentation) => (!found.complete || !found.authoritative || found.rows.some(candidate => candidate.match === "ambiguous" || !candidate.detailVerified));
function matchLabel(candidate: FoundUcpathTransaction): ReactNode {
  if (exactVerified(candidate)) return <TableStatus status="verifiedDone">Exact</TableStatus>;
  if (candidate.match === "different") return "Different action";
  return candidate.detailVerified ? "Possible" : "Detail unverified";
}

const foundRow = (candidate: FoundUcpathTransaction, checked: boolean, disabled: boolean, onSelect: () => void) => <TR key={candidate.transactionNumber} selected={checked}>
  <TableMark className="ds-table-held"><input type="radio" name="found-transaction" aria-label={`Select transaction ${candidate.transactionNumber}`}
    checked={checked} disabled={disabled} onChange={onSelect} /></TableMark>
  <TH scope="row" className="ds-table-held">{candidate.transactionNumber}</TH>
  <TD className="tabular-nums">{candidate.person}<span className="block text-body text-ui-muted">{candidate.employeeId}</span></TD>
  <TD>{candidate.transactionType}<span className="block whitespace-nowrap text-body text-ui-muted">Effective {candidate.effectiveDate}</span></TD>
  <TD className="whitespace-nowrap tabular-nums">{candidate.submittedAt}</TD>
  <TD>{matchLabel(candidate)}</TD>
</TR>;

const foundDetails = (found: FoundPresentation, selected: string, onSelect?: (transactionNumber: string) => void) => <>
  {!found.authoritative && <FailureNotice form="row" sentence="Could not verify the list" />}
  {!found.complete && <span className="text-caption text-ui-muted">Partial list</span>}
  {found.complete && found.authoritative && isUncertain(found) && <span className="text-caption text-ui-muted">Some matches need verification</span>}
  {found.rows.length === 0
    ? <p className="m-0 text-body text-ui-secondary">{isAbsent(found) ? "No matching transactions" : "No matches confirmed yet"}</p>
    : <TableScroll on="panel" region="Transactions found in UCPath" className="[--table-hold:104px]">
    <Table label="Transactions found in UCPath" on="panel" density="tight" className="w-max min-w-full">
    <THead><TR>
      <TH className="ds-table-mark ds-table-held"><span className="sr-only">Select</span></TH><TH className="ds-table-held">Transaction</TH>
      <TH>Person</TH><TH>Action</TH><TH>Submitted</TH><TH>Match</TH></TR></THead>
    <TBody>{found.rows.map(candidate => foundRow(candidate, found.authoritative && exactVerified(candidate) && selected === candidate.transactionNumber,
      !found.authoritative || !exactVerified(candidate) || !onSelect, () => onSelect?.(candidate.transactionNumber)))}</TBody>
  </Table></TableScroll>}
</>;

export function UcpathFoundTransactions({ presentation, selected, onSelect }: {
  presentation: UcpathFoundPresentation;
  selected?: string;
  onSelect?: (transactionNumber: string) => void;
}) {
  return <div className="flex min-w-0 flex-col gap-3" aria-label="UCPath found transactions">
    {presentation.state === "loading" && <p role="status" className="m-0 text-body text-ui-secondary">Reading transactions</p>}
    {presentation.state === "checking" && <p role="status" className="m-0 text-body text-ui-secondary">Checking again</p>}
    {presentation.state === "unavailable" && <FailureNotice form="row" sentence="Could not confirm submission" />}
    {presentation.state === "found" && foundDetails(presentation, selected ?? "", onSelect)}
  </div>;
}
