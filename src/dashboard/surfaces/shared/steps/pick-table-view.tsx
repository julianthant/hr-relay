import type { KeyboardEvent, ReactNode } from "react";
import { Circle, CircleCheck } from "lucide-react";
import { Input, Table, TBody, TD, TH, THead, TR } from "../../../ds/ui.js";
import { dsFocus, dsLayer } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/class-names.js";
import { PageCard } from "./page-card.js";

export type PickColumn = Readonly<{ id: string; label: string }>;
export type PickCell = Readonly<{ value: string; attention?: boolean }>;
export type PickRow = Readonly<{ id: string; label: string; cells: readonly PickCell[] }>;
export type PickTyped = Readonly<{ id: string; label: string; placeholder?: string; value: string }>;

const HELD_RADIO = cn("sticky left-0 w-9 min-w-9 bg-inherit pr-1 pl-3", dsLayer.sticky);
const HELD_NAME = cn("sticky left-9 bg-inherit pr-2 pl-1", dsLayer.sticky);
const NAME = "block w-max max-w-28 whitespace-normal font-medium text-ui-primary @sm:max-w-44";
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

function TypedCell({ typed, span, disabled, onText }: { typed: PickTyped; span: number; disabled: boolean; onText: (value: string) => void }) {
  return <TD colSpan={span} className="px-0"><div className="sticky left-9 flex w-[calc(100cqw-2.25rem)] items-center justify-between gap-2 pr-3 pl-1">
    <span className="whitespace-normal font-medium text-ui-primary">{typed.label}</span>
    <Input aria-label={typed.label} value={typed.value} placeholder={typed.placeholder} disabled={disabled}
      onChange={event => onText(event.target.value)} className="h-7 w-32 shrink-0 text-right font-medium text-ui-info tabular-nums" />
  </div></TD>;
}

export function PickTableView({ title, columns, rows, typed, chosen, onChoose, onText, disabled = false }: {
  title: string; columns: readonly PickColumn[]; rows: readonly PickRow[]; typed?: PickTyped;
  chosen?: string; onChoose: (id: string) => void; onText: (value: string) => void; disabled?: boolean;
}) {
  const last = columns.length - 1;
  const active = chosen !== undefined && (chosen === typed?.id || rows.some(item => item.id === chosen)) ? chosen : rows[0]?.id ?? typed?.id;
  const row = (id: string, label: string, cells: ReactNode) => {
    const selected = chosen === id;
    const pick = () => { if (!disabled) onChoose(id); };
    return <TR key={id} selected={selected} interactive={!disabled && !selected} onClick={pick} className={cn(!selected && "bg-[var(--ds-surface-1)]")}>
      <TD className={HELD_RADIO}><button type="button" role="radio" tabIndex={active === id ? 0 : -1} onKeyDown={moveChoice}
        aria-checked={selected} aria-label={label} disabled={disabled} onClick={event => { event.stopPropagation(); pick(); }}
        className={cn("block rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ui-info", selected ? "text-ui-info" : "text-ui-muted")}>
        {selected ? <CircleCheck aria-hidden className="size-3.5" /> : <Circle aria-hidden className="size-3.5" />}</button></TD>
      {cells}
    </TR>;
  };
  return <PageCard title={title} mode="Pick" className="overflow-visible">
    <div role="radiogroup" aria-label={title} tabIndex={0} className={cn("@container overflow-x-auto overscroll-x-contain rounded-b-[inherit]", dsFocus)}>
      <Table label={title} className="w-max min-w-full whitespace-nowrap">
        <THead><TR className="bg-inherit">
          <TH className={HELD_RADIO}><span className="sr-only">Choose</span></TH>
          {columns.map((column, index) => <TH key={column.id} align={index === last ? "right" : "left"}
            className={cn("text-caption font-normal normal-case", index === 0 ? HELD_NAME : index === last ? "pr-3 pl-2" : "px-2")}>{column.label}</TH>)}
        </TR></THead>
        <TBody>
          {rows.map(item => row(item.id, item.label, columns.map((column, index) => {
            const cell = item.cells[index];
            return <TD key={column.id} align={index === last ? "right" : "left"}
              className={cn("tabular-nums", index === 0 ? HELD_NAME : index === last ? "pr-3 pl-2" : "px-2",
                cell?.attention ? "text-ui-warning" : "text-ui-secondary")}><span className={index === 0 ? NAME : VALUE}>{cell?.value}</span></TD>;
          })))}
          {typed && row(typed.id, typed.label, <TypedCell typed={typed} span={columns.length} disabled={disabled} onText={onText} />)}
        </TBody>
      </Table>
    </div>
  </PageCard>;
}
