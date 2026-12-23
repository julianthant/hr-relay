import { ListChecks } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { Button, EmptyState, Input, SegmentedChoice, Table, TBody, TD, TH, THead, TR, VisuallyHidden } from "../../ds/ui.js";
import { dsIcon, dsText } from "../../ds/theme/tokens.js";
import { formatTime } from "../../lib/date-format.js";
import { cn } from "../../lib/class-names.js";
import { useIntakeListPage, type IntakeListPageController } from "./intake-list-page-model.js";
import { intakeRowLines, rowEditKey, type CheckedSession, type IntakeRowLine, type RowDraft, type RowEditing } from "./intake-stage-model.js";
import { correctionEditorLabel, exclusionEditorLabel, INTAKE_REVIEW_CONTROL_NAMES, INTAKE_REVIEW_COPY } from "./intake-review-model.js";

export function ListPager<T>({ label, page }: { label: string; page: IntakeListPageController<T> }) {
  if (page.pageCount === 1) return null;
  return <div className="flex shrink-0 items-center justify-between gap-[var(--ds-space-tight)]">
    <span aria-live="polite" className={cn(dsText.body, "tabular-nums text-[color:var(--ds-fg-muted)]")}>
      {`${String(page.firstItem)}–${String(page.lastItem)} of ${String(page.totalItems)}`}
    </span>
    <div role="group" aria-label={`${label} pages`} className="flex gap-[var(--ds-space-tight)]">
      <Button size="sm" variant="secondary" disabled={page.pageIndex === 0} onClick={() => page.goToPage(page.pageIndex - 1)}>Previous</Button>
      <Button size="sm" variant="secondary" disabled={page.pageIndex === page.pageCount - 1} onClick={() => page.goToPage(page.pageIndex + 1)}>Next</Button>
    </div>
  </div>;
}

type RowCommands = Readonly<{
  onCorrect: (sourceRow: number, field: string, correctedValue: string) => void;
  onExclude: (sourceRow: number, reason: string) => void;
}>;
type RowsLock = Readonly<{ locked: boolean; correctionLocked: boolean; pending: string | null }>;

function RowActions({ line, lock, opener, onEdit }: Readonly<{ line: IntakeRowLine; lock: RowsLock; opener: RowDraft["opener"]; onEdit: (next: RowEditing) => void }>) {
  const { sourceRow, fix } = line;
  const start = (field?: string) => onEdit({ line: line.key, sourceRow, field, fieldLabel: line.field, text: "" });
  return <span className="flex justify-end gap-[var(--ds-space-tight)]">
    {fix !== undefined && <Button ref={opener(rowEditKey({ sourceRow, field: fix }))} size="sm" variant="outline" disabled={lock.correctionLocked}
      aria-label={`${INTAKE_REVIEW_COPY.fixCell} row ${String(sourceRow)}, ${line.field}`} onClick={() => start(fix)}>{INTAKE_REVIEW_COPY.fixCell}</Button>}
    {line.editable && line.first && <Button ref={opener(rowEditKey({ sourceRow }))} size="sm" variant="ghost" disabled={lock.locked}
      aria-label={exclusionEditorLabel(sourceRow)} onClick={() => start()}>{INTAKE_REVIEW_COPY.exclude}</Button>}
  </span>;
}

function RowLine({ line, ...actions }: Readonly<{ line: IntakeRowLine; lock: RowsLock; opener: RowDraft["opener"]; onEdit: (next: RowEditing) => void }>) {
  return <TR className="h-10">
    <TD align="right" className="tabular-nums">{line.first ? String(line.sourceRow) : <VisuallyHidden>{String(line.sourceRow)}</VisuallyHidden>}</TD>
    <TD className={cn(line.status === "Rejected" ? "text-[color:var(--ds-status-failed-fg)]" : "text-[color:var(--ds-fg-muted)]")}>
      {line.first ? line.status : <VisuallyHidden>{line.status}</VisuallyHidden>}
    </TD>
    <TD>{line.field}</TD>
    <TD className="truncate text-[color:var(--ds-fg)]" title={line.value === "" ? undefined : line.value}>{line.value}</TD>
    <TD>{line.reason}</TD>
    <TD><RowActions line={line} {...actions} /></TD>
  </TR>;
}

function RowEditor({ editing, lock, onChange, onCancel, onCorrect, onExclude }: RowCommands & Readonly<{
  editing: RowEditing; lock: RowsLock; onChange: (next: RowEditing) => void; onCancel: () => void;
}>) {
  const { sourceRow, field, fieldLabel, text } = editing;
  const fixing = field !== undefined;
  const label = fixing ? INTAKE_REVIEW_COPY.correctedValue : INTAKE_REVIEW_COPY.reason;
  const empty = text.trim() === "";
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (lock.locked || empty) return;
    if (fixing) onCorrect(sourceRow, field, text);
    else onExclude(sourceRow, text.trim());
  };
  return <TR>
    <TD colSpan={2} />
    <TD colSpan={4}>
      <form role="group" aria-label={fixing ? correctionEditorLabel(sourceRow, fieldLabel) : exclusionEditorLabel(sourceRow)}
        className="flex items-center gap-[var(--ds-space-tight)]" onSubmit={save}>
        <Input autoFocus autoComplete="off" required aria-label={label} placeholder={label} value={text}
          name={INTAKE_REVIEW_CONTROL_NAMES[fixing ? "correctedValue" : "exclusionReason"]}
          disabled={fixing ? lock.correctionLocked : lock.locked} onChange={event => onChange({ ...editing, text: event.currentTarget.value })} />
        <Button size="sm" variant="ghost" disabled={lock.locked} onClick={onCancel}>{INTAKE_REVIEW_COPY.cancel}</Button>
        <Button size="sm" type="submit" variant="secondary" disabled={lock.locked || empty} loading={lock.pending === rowEditKey(editing)}>
          {fixing ? INTAKE_REVIEW_COPY.save : INTAKE_REVIEW_COPY.exclude}
        </Button>
      </form>
    </TD>
  </TR>;
}

function RowsTable({ owner, lines, lock, draft, onCorrect, onExclude }: RowCommands & Readonly<{
  owner: string; lines: readonly IntakeRowLine[]; lock: RowsLock; draft: RowDraft;
}>) {
  const { editing, edit, opener, cancel } = draft;
  const page = useIntakeListPage(owner, lines);
  return <>
    <div className="min-h-0 overflow-y-auto">
      <Table label={INTAKE_REVIEW_COPY.tableLabel} layout="fixed">
        <THead><TR>
          {INTAKE_REVIEW_COPY.columns.map((column, index) => <TH key={column} align={index === 0 ? "right" : undefined}
            className={["w-14", "w-24", "w-1/6", "w-1/6", undefined][index]}>{column}</TH>)}
          <TH className="w-32"><VisuallyHidden>Actions</VisuallyHidden></TH>
        </TR></THead>
        <TBody>{page.items.flatMap(line => [
          <RowLine key={line.key} line={line} lock={lock} opener={opener} onEdit={edit} />,
          ...(editing?.line === line.key && line.editable
            ? [<RowEditor key={`${line.key}:edit`} editing={editing} lock={lock} onChange={edit} onCancel={cancel} onCorrect={onCorrect} onExclude={onExclude} />] : []),
        ])}</TBody>
      </Table>
    </div>
    <ListPager label={INTAKE_REVIEW_COPY.tableLabel} page={page} />
  </>;
}

type ReviewProps = RowCommands & Readonly<{
  session: IntakeSessionWire; checked: CheckedSession | undefined; draft: RowDraft; busy: boolean; canDraftCorrection: boolean;
  readConfirmed: boolean; pending: string | null; recheck: (() => void) | undefined;
}>;

export function ValidationReview({ session, checked, draft, busy, canDraftCorrection, readConfirmed, pending, recheck, onCorrect, onExclude }: ReviewProps) {
  const [chosen, setChosen] = useState<"rejected" | "all">();
  if (checked === undefined) {
    return <EmptyState icon={<ListChecks aria-hidden className={dsIcon.lg} />} title={INTAKE_REVIEW_COPY.notChecked} />;
  }
  const rejected = new Set(checked.validation.rejected.map(reject => reject.sourceRow)).size;
  const scope = chosen ?? (rejected > 0 && session.state !== "enqueued" ? "rejected" : "all");
  const closed = session.state === "enqueued" || session.state === "discarded";
  const lines = intakeRowLines(session, checked, scope);
  return <>
    <div className="flex shrink-0 items-center gap-[var(--ds-space-cozy)]">
      <SegmentedChoice hideLabel label="Show rows" value={scope} onChange={setChosen}
        options={[{ value: "rejected", label: `Rejected ${String(rejected)}` }, { value: "all", label: `All ${String(session.rowCount)}` }]} />
      <span className={cn(dsText.body, "ml-auto text-[color:var(--ds-fg-muted)]")}>{readConfirmed && `Checked ${formatTime(checked.validation.validatedAt)}`}</span>
      {recheck !== undefined && <Button data-intake-check="" size="sm" variant="secondary" loading={pending === "validate"} disabled={busy} onClick={recheck}>Check rows again</Button>}
    </div>
    {lines.length === 0
      ? <EmptyState title={INTAKE_REVIEW_COPY.noRejections} />
      : <RowsTable owner={`${session.intakeSessionId}:${scope}`} lines={lines} draft={draft} onCorrect={onCorrect} onExclude={onExclude}
        lock={{ locked: busy || closed, correctionLocked: closed || (busy && !canDraftCorrection), pending }} />}
  </>;
}
