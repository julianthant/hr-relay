import { Table2 } from "lucide-react";
import { useState } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { Button, EmptyState, LockedValue, Select, Table, TBody, TD, TH, THead, TR } from "../../ds/ui.js";
import { dsIcon, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { columnLabel, headerMissingText, lockReason, sourceLabel, type DetectedColumn } from "./intake-model.js";

type IntakeTarget = IntakeSessionWire["targets"][number];
type GridProps = Readonly<{
  session: IntakeSessionWire; busy: boolean; pending: string | null; onConfirm: (targetFieldId: string, sourceColumnId: string) => void;
}>;

function ColumnPicker({ target, bound, columns, locked, onPick }: Readonly<{
  target: IntakeTarget; bound: DetectedColumn | undefined; columns: readonly DetectedColumn[]; locked: string | undefined; onPick: (sourceColumnId: string) => void;
}>) {
  if (locked !== undefined) return <LockedValue value={bound === undefined ? "Not matched" : columnLabel(bound)} reason={locked} />;
  return <Select aria-label={`Source column for ${target.label}`} value={bound?.sourceColumnId ?? ""}
    onChange={event => { if (event.currentTarget.value !== "") onPick(event.currentTarget.value); }}>
    <option value="">Not matched</option>
    {columns.map(column => <option key={column.sourceColumnId} value={column.sourceColumnId}>{columnLabel(column)}</option>)}
  </Select>;
}

function SuggestedColumns({ field, columns, locked, accepting, onAccept }: Readonly<{
  field: string; columns: readonly DetectedColumn[]; locked: boolean; accepting: boolean; onAccept: (sourceColumnId: string) => void;
}>) {
  const [pressed, setPressed] = useState<string>();
  return <span className="flex flex-wrap gap-[var(--ds-space-tight)]">
    {columns.map(column => <Button key={column.sourceColumnId} size="sm" variant="outline" disabled={locked}
      loading={accepting && pressed === column.sourceColumnId} aria-label={`Use ${columnLabel(column)} for ${field}`}
      onClick={() => {
        setPressed(column.sourceColumnId);
        onAccept(column.sourceColumnId);
      }}>
      {`Use ${columnLabel(column)}`}
    </Button>)}
  </span>;
}

function MappingRow({ target, session, busy, pending, onConfirm }: GridProps & Readonly<{ target: IntakeTarget }>) {
  const columnOf = (id: string | undefined) => session.columns.find(column => column.sourceColumnId === id);
  const bound = columnOf(session.bindings.find(binding => binding.targetFieldId === target.targetFieldId)?.sourceColumnId);
  const suggested = session.suggestions.flatMap(suggestion =>
    suggestion.targetFieldId === target.targetFieldId ? columnOf(suggestion.sourceColumnId) ?? [] : []);
  const locked = lockReason(session, busy);
  const pick = (sourceColumnId: string) => onConfirm(target.targetFieldId, sourceColumnId);
  return <TR>
    <TD className={cn(dsText.ui, "text-[color:var(--ds-fg)]")}>
      {target.label}
      {target.required && <span className={cn(dsText.body, "ml-[var(--ds-space-base)]",
        bound === undefined ? "text-[color:var(--ds-status-waiting-fg)]" : "text-[color:var(--ds-fg-muted)]")}>Required</span>}
    </TD>
    <TD><ColumnPicker target={target} bound={bound} columns={session.columns} locked={locked} onPick={pick} /></TD>
    <TD className="truncate">
      {bound === undefined
        ? <SuggestedColumns field={target.label} columns={suggested} locked={locked !== undefined} accepting={pending === `bind:${target.targetFieldId}`} onAccept={pick} />
        : bound.samples.slice(0, 3).join(" · ")}
    </TD>
  </TR>;
}

export function SheetPlaceholder({ title }: Readonly<{ title: string }>) {
  return <EmptyState icon={<Table2 aria-hidden className={dsIcon.lg} />} title={title} />;
}

export function MappingGrid(props: GridProps) {
  const { session } = props;
  if (session.headerFingerprint === null) {
    return <SheetPlaceholder title={headerMissingText(session.headerDiscoveryReason)} />;
  }
  return <Table label={`Columns in ${sourceLabel(session)}`} layout="fixed">
    <THead><TR><TH className="w-1/4">Field</TH><TH className="w-1/3">Column</TH><TH>In the file</TH></TR></THead>
    <TBody>{session.targets.map(target => <MappingRow key={target.targetFieldId} target={target} {...props} />)}</TBody>
  </Table>;
}
