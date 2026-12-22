import type { KeyboardEvent, ReactNode } from "react";
import { Circle, CircleCheck } from "lucide-react";
import { Input, Table, TBody, TD, TH, THead, TR } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { PageCard } from "./page-card.js";

export type PickColumn = Readonly<{ id: string; label: string }>;
export type PickCell = Readonly<{ value: string; attention?: boolean }>;
export type PickRow = Readonly<{ id: string; label: string; cells: readonly PickCell[] }>;
export type PickTyped = Readonly<{ id: string; label: string; placeholder?: string; value: string }>;

const breaksWords = (column: PickColumn) => column.label === "Department" && "w-2/5 [overflow-wrap:anywhere]";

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

export function PickTableView({ title, columns, rows, typed, chosen, onChoose, onText, disabled = false }: {
  title: string; columns: readonly PickColumn[]; rows: readonly PickRow[]; typed?: PickTyped;
  chosen?: string; onChoose: (id: string) => void; onText: (value: string) => void; disabled?: boolean;
}) {
  const last = columns.length - 1;
  const active = chosen !== undefined && (chosen === typed?.id || rows.some(item => item.id === chosen)) ? chosen : rows[0]?.id ?? typed?.id;
  const row = (id: string, label: string, cells: ReactNode) => {
    const selected = chosen === id;
    const pick = () => { if (!disabled) onChoose(id); };
    return <TR key={id} selected={selected} interactive={!disabled && !selected} onClick={pick}>
      <TD className="w-9 pr-1 pl-3"><button type="button" role="radio" tabIndex={active === id ? 0 : -1} onKeyDown={moveChoice}
        aria-checked={selected} aria-label={label} disabled={disabled} onClick={event => { event.stopPropagation(); pick(); }}
        className={cn("block rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ui-info", selected ? "text-ui-info" : "text-ui-muted")}>
        {selected ? <CircleCheck aria-hidden className="size-3.5" /> : <Circle aria-hidden className="size-3.5" />}</button></TD>
      {cells}
    </TR>;
  };
  return <PageCard title={title} mode="Pick">
    <div role="radiogroup" aria-label={title} className="overflow-x-auto">
      <Table label={title}>
        <THead><TR>
          <TH className="w-9 pr-1 pl-3"><span className="sr-only">Choose</span></TH>
          {columns.map((column, index) => <TH key={column.id} align={index === last ? "right" : "left"}
            className={cn("text-caption font-normal normal-case", index === last ? "pr-3 pl-1" : "px-1", breaksWords(column))}>{column.label}</TH>)}
        </TR></THead>
        <TBody>
          {rows.map(item => row(item.id, item.label, columns.map((column, index) => {
            const cell = item.cells[index];
            return <TD key={column.id} align={index === last ? "right" : "left"}
              className={cn("tabular-nums", index === last ? "pr-3 pl-1" : "px-1", breaksWords(column),
                index === 0 ? "font-medium text-ui-primary" : cell?.attention ? "text-ui-warning" : "text-ui-secondary")}>{cell?.value}</TD>;
          })))}
          {typed && row(typed.id, typed.label, <>
            <TD className="px-1 font-medium text-ui-primary">{typed.label}</TD>
            <TD align="right" colSpan={Math.max(1, columns.length - 1)} className="pr-3 pl-1"><Input aria-label={typed.label} value={typed.value} placeholder={typed.placeholder} disabled={disabled}
              onChange={event => onText(event.target.value)} className="ml-auto h-7 w-36 text-right font-medium text-ui-info tabular-nums" /></TD>
          </>)}
        </TBody>
      </Table>
    </div>
  </PageCard>;
}
