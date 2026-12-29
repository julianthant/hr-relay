import { useId, useState, type ReactNode } from "react";
import type { CandidateTableWire } from "../../../../models/dashboard/run-decision.js";
import { Button, Input, Table, TableDiffers, TBody, TD, TH, THead, TR } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { PickRadio, PickTableView } from "../../shared/steps/pick-table-view.js";
import { TYPED_ROW } from "./log-decision-model.js";
import { differingFields, type RosterComparison } from "./roster-comparison-model.js";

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

const plainSource = (_id: string, label: string): ReactNode => <span>{label}</span>;

export function RosterRows({ comparison, source = plainSource, children }: { comparison: RosterComparison; source?: typeof plainSource; children?: ReactNode }) {
  const { sources } = comparison;
  return <Table label="Roster rows compared" kind="compare" on="panel" density="tight" className={sources.length > 3 ? "@min-[421px]:min-w-[960px]" : undefined}>
    <THead className="sr-only"><TR><TH>Field</TH>{sources.map(({ id, label }) => <TH key={id}>{label}</TH>)}</TR></THead>
    <TBody>
      <TR><TH scope="row">Row</TH>{sources.map(({ id, label }) => <TD key={id} className={cn(SOURCE, "*:col-span-2")}>{source(id, label)}</TD>)}</TR>
      {differingFields(comparison).map(field => <TR key={field.id}>
        <TH scope="row">{field.label}</TH>
        {sources.map(({ id, cellLabel }, index) => <TD key={id} data-label={cellLabel} tone={field.differs ? "attention" : undefined} className={SOURCE}>
          {field.differs ? <TableDiffers>{field.values[index]}</TableDiffers> : field.values[index]}
        </TD>)}
      </TR>)}
      {children}
    </TBody>
  </Table>;
}

function CapturedRow({ id, comparison, index }: { id: string; comparison: RosterComparison; index: number }) {
  const { label } = comparison.sources[index];
  return <div id={id} className="flex min-w-0 flex-col gap-2">
    <p className="m-0 text-body text-ui-secondary [overflow-wrap:anywhere]">{label}</p>
    <Table label={label} kind="compare" on="panel" density="tight">
      <THead className="sr-only"><TR><TH>Field</TH><TH>Value</TH></TR></THead>
      <TBody>{comparison.fields.map(field => <TR key={field.id}>
        <TH scope="row">{field.label}</TH>
        <TD data-label="Value">{field.values[index]}</TD>
      </TR>)}</TBody>
    </Table>
  </div>;
}

export function RosterComparisonTable({ comparison, table, chosen, onChoose, text, onText, disabled = false }: PickTableProps & { comparison: RosterComparison }) {
  const [opened, setOpened] = useState<string>();
  const detailId = useId();
  const { sources } = comparison;
  const { typed } = table;
  const active = chosen ?? sources[0].id;
  const openedIndex = sources.findIndex(({ id }) => id === opened);
  const radio = (id: string, label: string) => <PickRadio label={label} selected={chosen === id} active={active === id} disabled={disabled} onPick={() => onChoose(id)}>{label}</PickRadio>;
  return <div className="flex min-w-0 flex-col gap-3">
    <div role="radiogroup" aria-label={table.title} className={cn("flex min-w-0 flex-col gap-3", sources.length > 3 && "overflow-x-auto")}>
      <RosterRows comparison={comparison} source={radio}>
        <TR><TH scope="row">Full row</TH>{sources.map(({ id, label, cellLabel }) => <TD key={id} data-label={cellLabel} className={SOURCE}>
          <Button type="button" variant="ghost" size="sm" className="-ml-1.5 justify-self-start" aria-label={`${opened === id ? "Hide" : "Show"} ${label}`} aria-expanded={opened === id}
            aria-controls={opened === id ? detailId : undefined} onClick={() => setOpened(opened === id ? undefined : id)}>{opened === id ? "Hide" : "Show"}</Button>
        </TD>)}</TR>
      </RosterRows>
      {typed && <div className="flex max-w-[640px] items-center justify-between gap-2">
        {radio(TYPED_ROW, typed.label)}
        <Input aria-label={typed.label} value={text} placeholder={typed.placeholder} disabled={disabled} onChange={event => onText(event.target.value)}
          className="h-6 w-32 shrink-0 text-right font-medium text-ui-info tabular-nums" />
      </div>}
    </div>
    {openedIndex >= 0 && <CapturedRow id={detailId} comparison={comparison} index={openedIndex} />}
  </div>;
}
