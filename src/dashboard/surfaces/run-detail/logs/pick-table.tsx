import { Fragment, useId, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { CandidateTableWire } from "../../../../models/dashboard/run-decision.js";
import { Button, Input, Table, TableDiffers, TBody, TD, TH, THead, TR } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { PickRadio, PickTableView } from "../../shared/steps/pick-table-view.js";
import { TYPED_ROW } from "./log-decision-model.js";
import { differingFields, type RosterComparison, type RosterField } from "./roster-comparison-model.js";

type PickTableProps = {
  table: CandidateTableWire; chosen?: string; onChoose: (id: string) => void; text: string; onText: (value: string) => void; disabled?: boolean;
};

export function PickTable({ table, chosen, onChoose, text, onText, disabled = false }: PickTableProps) {
  return <PickTableView title={table.title} columns={table.columns} chosen={chosen} onChoose={onChoose} onText={onText} disabled={disabled}
    rows={table.rows.map(item => ({ id: item.id, label: item.name, cells: table.columns.map(column => {
      const cell = item.cells.find(candidate => candidate.columnId === column.id);
      return { value: cell?.value ?? "", attention: cell?.tone === "attention" };
    }) }))}
    typed={table.typed && { id: TYPED_ROW, label: table.typed.label, placeholder: table.typed.placeholder, value: text }} />;
}

const SOURCE = "relative @min-[421px]:pl-6";

export function RosterRows({ comparison }: { comparison: RosterComparison }) {
  const { sources } = comparison;
  return <div className={sources.length > 3 ? "max-w-[420px]" : undefined}><Table label="Roster rows compared" kind="compare" on="panel" density="tight">
    <THead className="sr-only"><TR><TH>Field</TH>{sources.map(({ id, label }) => <TH key={id}>{label}</TH>)}</TR></THead>
    <TBody>
      <TR><TH scope="row">Row</TH>{sources.map(({ id, label }) => <TD key={id} className={cn(SOURCE, "*:col-span-2")}><span>{label}</span></TD>)}</TR>
      {differingFields(comparison).map(field => <TR key={field.id}>
        <TH scope="row">{field.label}</TH>
        {sources.map(({ id, cellLabel }, index) => <TD key={id} data-label={cellLabel} tone={field.differs ? "attention" : undefined} className={SOURCE}>
          {field.differs ? <TableDiffers>{field.values[index]}</TableDiffers> : field.values[index]}
        </TD>)}
      </TR>)}
    </TBody>
  </Table></div>;
}

const HEADLINE_FIELD = "fullName";
const OPTION = "min-w-0 rounded-md";
const FIELD_COLUMNS = "grid grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)] gap-x-4";

const shownValue = (value: string): ReactNode => value || <><span aria-hidden>—</span><span className="sr-only">No value</span></>;

function headlineFirst(comparison: RosterComparison): readonly RosterField[] {
  const fields = differingFields(comparison);
  return [...fields.filter(({ id }) => id === HEADLINE_FIELD), ...fields.filter(({ id }) => id !== HEADLINE_FIELD)];
}

function ComparedValue({ field: { id, label, values, differs }, index }: { field: RosterField; index: number }) {
  const value = values[index];
  const headline = id === HEADLINE_FIELD && value !== "";
  return <span className={cn("col-span-2 first:pr-20", headline ? "text-control" : "grid grid-cols-subgrid items-baseline text-body")}>
    <span className={headline ? "sr-only" : "text-ui-muted"}>{label} </span>
    <span className={differs ? "font-semibold" : "text-ui-secondary"}>{shownValue(value)}</span>
    {differs && <span className="sr-only"> (differs)</span>}
  </span>;
}

function CapturedRow({ id, label, fields, index }: { id: string; label: string; fields: readonly RosterField[]; index: number }) {
  return <div id={id} role="group" aria-label={label} className="col-span-2 pt-1 pr-2 pb-3 pl-8">
    <dl className={cn(FIELD_COLUMNS, "m-0 gap-y-1.5 text-body [overflow-wrap:anywhere]")}>
      {fields.map(field => <Fragment key={field.id}>
        <dt className="text-ui-muted">{field.label}</dt>
        <dd className="m-0">{shownValue(field.values[index])}</dd>
      </Fragment>)}
    </dl>
  </div>;
}

type RosterOptionProps = {
  comparison: RosterComparison; index: number; selected: boolean; active: boolean; disabled: boolean; opened: boolean; onPick: () => void; onToggle: () => void;
};

function RosterOption({ comparison, index, selected, active, disabled, opened, onPick, onToggle }: RosterOptionProps) {
  const valuesId = useId();
  const detailId = useId();
  const { label } = comparison.sources[index];
  return <div className={cn(OPTION, "grid grid-cols-[minmax(0,1fr)_auto]", selected && "bg-ui-selected")}>
    <PickRadio label={label} describedBy={valuesId} selected={selected} active={active} disabled={disabled} onPick={onPick}
      className="col-span-2 col-start-1 row-start-1">
      <span id={valuesId} className={cn(FIELD_COLUMNS, "gap-y-0.5")}>
        {headlineFirst(comparison).map(field => <ComparedValue key={field.id} field={field} index={index} />)}
      </span>
      <span className="text-body text-pretty text-ui-secondary">{label}</span>
    </PickRadio>
    <Button type="button" variant="ghost" size="sm" className="col-start-2 row-start-1 mt-[5px] mr-1 self-start" aria-label={`Details for ${label}`}
      aria-expanded={opened} aria-controls={opened ? detailId : undefined} onClick={onToggle}>
      Details<ChevronRight aria-hidden className={cn("size-3.5 transition-transform motion-reduce:transition-none", opened && "rotate-90")} />
    </Button>
    {opened && <CapturedRow id={detailId} label={label} fields={comparison.fields} index={index} />}
  </div>;
}

export function RosterComparisonTable({ comparison, table, chosen, onChoose, text, onText, disabled = false }: PickTableProps & { comparison: RosterComparison }) {
  const [opened, setOpened] = useState<string>();
  const { sources } = comparison;
  const { typed } = table;
  const active = chosen ?? sources[0].id;
  return <div role="radiogroup" aria-label={table.title} className="-mx-2 flex min-w-0 flex-col gap-1">
    {sources.map(({ id }, index) => <RosterOption key={id} comparison={comparison} index={index} selected={chosen === id} active={active === id}
      disabled={disabled} opened={opened === id} onPick={() => onChoose(id)} onToggle={() => setOpened(opened === id ? undefined : id)} />)}
    {typed && <div className={cn(OPTION, "flex flex-wrap items-center gap-x-1 self-start pr-2", chosen === TYPED_ROW && "bg-ui-selected")}>
      <PickRadio label={typed.label} selected={chosen === TYPED_ROW} active={active === TYPED_ROW} disabled={disabled} onPick={() => onChoose(TYPED_ROW)}>
        <span className="text-control">{typed.label}</span>
      </PickRadio>
      <Input aria-label={typed.label} value={text} placeholder={typed.placeholder} disabled={disabled} onChange={event => onText(event.target.value)}
        className="h-6 w-32 shrink-0 tabular-nums" />
    </div>}
  </div>;
}
