import type { KeyboardEvent, ReactNode } from "react";
import { Circle, CircleCheck } from "lucide-react";
import { Input, Table, TableMark, TBody, TD, TH, THead, TR } from "../../../ds/ui.js";
import { dsFocus } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/class-names.js";

export type PickColumn = Readonly<{ id: string; label: string }>;
export type PickCell = Readonly<{ value: string; attention?: boolean }>;
export type PickRow = Readonly<{ id: string; label: string; cells: readonly PickCell[] }>;
export type PickTyped = Readonly<{ id: string; label: string; placeholder?: string; value: string }>;

const NAME = "block w-max max-w-25 whitespace-normal font-medium @sm:max-w-44";
const VALUE = "block w-max max-w-29 whitespace-normal @sm:max-w-none";

function moveChoice(event: KeyboardEvent<HTMLButtonElement>) {
  const forward = event.key === "ArrowDown" || event.key === "ArrowRight";
  if (!forward && event.key !== "ArrowUp" && event.key !== "ArrowLeft") return;
  const button = event.currentTarget;
  const group = button.closest('[role="radiogroup"]');
  if (!group || button.disabled) return;
  event.preventDefault();
  const options = [...group.querySelectorAll<HTMLButtonElement>('button[role="radio"]:enabled')];
  const index = options.indexOf(button);
  const next = options[(index + (forward ? 1 : -1) + options.length) % options.length];
  next.focus();
  next.click();
}

export function PickRadio({ label, describedBy, selected, active, disabled, onPick, className, children }: {
  label: string; describedBy?: string; selected: boolean; active: boolean; disabled: boolean; onPick: () => void; className?: string; children?: ReactNode;
}) {
  return <button type="button" role="radio" tabIndex={active ? 0 : -1} onKeyDown={moveChoice}
    aria-checked={selected} aria-label={label} aria-describedby={describedBy} disabled={disabled} onClick={event => {
      event.stopPropagation();
      onPick();
    }}
    className={cn("block outline-none focus-visible:ring-2 focus-visible:ring-ui-info", selected ? "text-ui-info" : "text-ui-muted",
      children === undefined ? "rounded-full" : "flex min-w-0 items-start gap-2.5 rounded-md p-2 text-left [&>svg]:mt-0.5 [&>svg]:shrink-0",
      children !== undefined && !selected && "enabled:hover:bg-ui-fill", className)}>
    {selected ? <CircleCheck aria-hidden className="size-3.5" /> : <Circle aria-hidden className="size-3.5" />}
    {children !== undefined && <span className="flex min-w-0 flex-col gap-0.5 text-ui-primary [overflow-wrap:anywhere]">{children}</span>}
  </button>;
}

function TypedCell({ typed, span, disabled, onText }: { typed: PickTyped; span: number; disabled: boolean; onText: (value: string) => void }) {
  return <TD colSpan={span} className="px-0 py-1"><div className="sticky left-9 flex w-[calc(100cqw-2.25rem)] items-center justify-between gap-2 pr-2">
    <span className="whitespace-normal font-medium text-ui-primary">{typed.label}</span>
    <Input aria-label={typed.label} value={typed.value} placeholder={typed.placeholder} disabled={disabled}
      onChange={event => onText(event.target.value)} className="h-6 w-32 shrink-0 text-right font-medium text-ui-info tabular-nums" />
  </div></TD>;
}

export function PickTableView({ title, columns, rows, typed, chosen, onChoose, onText, disabled = false }: {
  title: string; columns: readonly PickColumn[]; rows: readonly PickRow[]; typed?: PickTyped;
  chosen?: string; onChoose: (id: string) => void; onText: (value: string) => void; disabled?: boolean;
}) {
  const active = chosen !== undefined && (chosen === typed?.id || rows.some(item => item.id === chosen)) ? chosen : rows[0]?.id ?? typed?.id;
  const row = (id: string, label: string, cells: ReactNode) => {
    const selected = chosen === id;
    const pick = () => { if (!disabled) onChoose(id); };
    return <TR key={id} selected={selected} interactive={!disabled && !selected} onClick={pick}>
      <TableMark className="ds-table-held"><PickRadio label={label} selected={selected} active={active === id} disabled={disabled} onPick={pick} /></TableMark>
      {cells}
    </TR>;
  };
  return <div role="radiogroup" aria-label={title} tabIndex={0} data-on="panel" className={cn("ds-table-scroll @container rounded-md", dsFocus)}>
    <Table label={title} on="panel" density="tight" className="w-max min-w-full whitespace-nowrap">
      <THead><TR>
        <TH className="ds-table-mark ds-table-held"><span className="sr-only">Choose</span></TH>
        {columns.map((column, index) => <TH key={column.id} className={index === 0 ? "ds-table-held" : undefined}>{column.label}</TH>)}
      </TR></THead>
      <TBody>
        {rows.map(item => row(item.id, item.label, columns.map((column, index) => {
          const cell = item.cells[index];
          const value = cell?.value && <span className={index === 0 ? NAME : VALUE}>{cell.value}</span>;
          return index === 0 ? <TH key={column.id} scope="row" className="ds-table-held">{value}</TH>
            : <TD key={column.id} tone={cell?.attention ? "attention" : undefined}>{value}</TD>;
        })))}
        {typed && row(typed.id, typed.label, <TypedCell typed={typed} span={columns.length} disabled={disabled} onText={onText} />)}
      </TBody>
    </Table>
  </div>;
}
