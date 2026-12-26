import { Tooltip } from "../../../ds/ui.js";
import { useId, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { dsFocus, dsIcon, dsLayer } from '../../../ds/theme/tokens.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuTrigger } from '../../../ds/primitives/dropdown-menu.js';
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from '../../../ds/primitives/dropdown-menu-selection.js';
import { useToasts } from '../../../ds/primitives/toast-model.js';
import type { Field } from './sheets-v2-model.js';
import { additionalMappedFields } from './sheets-v2-library-model.js';
import { mappingPickerFinalFocus, panelTabIndex, useClearedMappingFocus } from './sheets-v2-focus-model.js';
import {
  cellAt, cellsOf, matchedCount, PREVIEW_GUTTER_WIDTH, PREVIEW_ROW_HEIGHT, samplesOf, useCellSelection, useGridScroll,
  type Cell, type CellPick, type Dataset, type Mapping, type previewWindow,
} from './sheets-v2-dataset-model.js';
import { keepPanelFocus, MENU, PANEL_ROW, TOOLBAR_TRACKS } from './sheets-v2-menu.js';
import {
  Grey, ReadOnlyColumns, SheetToolbar, V2Button, WorksheetPicker, type CopyControl, type MappingNotice, type SheetSearch, type WorksheetControl,
} from './sheets-v2-ui.js';
type Patch = Record<string, string | null>;
const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const MAX_SCROLL_WIDTH_PX = 16_000_000;
const style = (cell: Cell) => `${cell.fill ? `background:${cell.fill};` : ''}${cell.align ? `text-align:${cell.align};` : ''}`;
const Highlight = ({ text, query }: { text: string; query: string }) => {
  const at = query ? text.toLowerCase().indexOf(query) : -1;
  return at < 0 ? <>{text}</> : <>{text.slice(0, at)}<mark className="rounded-sm bg-[color-mix(in_srgb,var(--ds-fg)_22%,transparent)] text-inherit">{text.slice(at, at + query.length)}</mark>{text.slice(at + query.length)}</>;
};
const matchingRows = (headers: Dataset['headers'], rows: Dataset['rows'], query: string): readonly number[] =>
  rows.flatMap((row, index) => headers.some((_, column) => cellAt(row, column).text.toLowerCase().includes(query)) ? [index] : []);
type PreviewWindow = ReturnType<typeof previewWindow>;
type HeaderReview = Readonly<{ original: readonly string[]; competing?: ReadonlyMap<number, string>; invalid?: string }>;
type GridView = Readonly<{ dataset: Dataset; windowed: boolean; rowCount: number; columnWidth: number; columns: PreviewWindow; rows: PreviewWindow; marked: number;
  rowIndex: (index: number) => number; heads: { current: (HTMLTableCellElement | null)[] }; viewport: { current: HTMLDivElement | null }; pick: CellPick; query: string; headerReview?: HeaderReview }>;
function GridHead({ grid: { windowed, columns, marked, heads, headerReview }, headers }: { grid: GridView; headers: readonly string[] }) {
  return <thead className={`sticky top-0 ${dsLayer.sticky} bg-ui-panel`}><tr aria-rowindex={windowed ? 1 : undefined}><th className={`w-9 px-2 py-1.5 ${headerReview?.competing?.size ? 'h-12' : ''}`} />
    {columns.before > 0 && <th aria-hidden="true" />}
    {headers.map((header, offset) => {
      const c = columns.start + offset;
      const original = headerReview?.original[c] ?? header;
      const trimmed = original.trim();
      const label = trimmed ? original + header.slice(trimmed.length) : header;
      const issue = headerReview?.competing?.get(c);
      return <Tooltip key={header} content={original || header} whenCut variant="wrap"><th
        ref={windowed ? undefined : element => { heads.current[c] = element; }} scope="col" data-marked={c === marked || undefined}
        aria-colindex={windowed ? c + 2 : undefined}
        className="whitespace-nowrap px-2.5 py-1.5 text-left align-top font-normal text-ui-muted">
        <span className={windowed ? 'block truncate whitespace-pre' : 'whitespace-pre'}>{label}</span>
        {issue && <span className="block truncate text-[color:var(--warning)]">{issue}</span>}
      </th></Tooltip>;
    })}
    {columns.after > 0 && <th aria-hidden="true" />}
  </tr></thead>;
}
function GridRow({ grid: { windowed, columns, marked, dataset, viewport, pick, query }, r, i }: { grid: GridView; r: number; i: number }) {
  const line = 'border-t border-ui-stroke', gap = <td aria-hidden="true" className={line} />;
  return <tr {...windowed ? { 'aria-rowindex': r + 2, style: { height: PREVIEW_ROW_HEIGHT } } : { className: line }}>
    <td className={`px-2 text-right tabular-nums text-ui-muted ${windowed ? line : 'py-1'}`}>{i + 1}</td>
    {columns.before > 0 && gap}
    {cellsOf(dataset.rows[i], columns.start, columns.end).map((cell, offset) => {
      const c = columns.start + offset, on = pick.inside(r, c);
      return <Tooltip key={c} content={windowed ? cell.text : undefined} whenCut variant="wrap">
        <td tabIndex={-1} data-cell={`${r}:${c}`} onMouseDown={event => {
          if (event.button !== 0) return;
          event.preventDefault();
          viewport.current?.focus({ preventScroll: true });
          pick.down(r, c, event.shiftKey);
        }} onMouseEnter={() => pick.enter(r, c)}
        aria-colindex={windowed ? c + 2 : undefined}
        style={on ? { boxShadow: pick.edge(r, c) } : cell.fill ? { '--sv2-fill': cell.fill } as CSSProperties : undefined}
        data-selected={on || undefined} data-marked={c === marked || undefined} data-fill={cell.fill && !on ? '' : undefined}
        className={`whitespace-nowrap px-2.5 ${windowed ? `truncate ${line}` : 'py-1'} ${cell.align === 'right' ? 'text-right tabular-nums' : ''}`}>
          <Highlight text={cell.text} query={query} /></td></Tooltip>;
    })}
    {columns.after > 0 && gap}
  </tr>;
}
function GridTable({ grid }: { grid: GridView }) {
  const { dataset, windowed, rowCount, columnWidth, columns, rows, query } = grid;
  const columnCount = dataset.headers.length, headers = dataset.headers.slice(columns.start, columns.end);
  const bodyWidth = 1 + headers.length + Number(columns.before > 0) + Number(columns.after > 0);
  return <table aria-label="Worksheet table"
    {...windowed && { 'aria-rowcount': Math.max(1, rowCount) + 1, 'aria-colcount': columnCount + 1, style: { width: PREVIEW_GUTTER_WIDTH + columnCount * columnWidth } }}
    className={`sv2-grid select-none ds-text-body ${windowed ? 'min-w-full table-fixed border-separate border-spacing-0' : 'w-full border-collapse'}`}>
    {windowed && <colgroup><col style={{ width: PREVIEW_GUTTER_WIDTH }} />
      {columns.before > 0 && <col style={{ width: columns.before }} />}
      {headers.map(header => <col key={header} style={{ width: columnWidth }} />)}
      {columns.after > 0 && <col style={{ width: columns.after }} />}
    </colgroup>}
    <GridHead grid={grid} headers={headers} />
    <tbody>
      {rowCount === 0 && <tr aria-rowindex={windowed ? 2 : undefined}><td /><td colSpan={Math.max(bodyWidth - 1, 1)} className="px-2.5 py-2 text-ui-muted">
        <span className={windowed ? 'sticky left-2.5 inline-block whitespace-nowrap' : undefined}>{query ? 'No rows match' : 'No rows yet'}</span>
      </td></tr>}
      <SpacerRow height={rows.before} columns={bodyWidth} />
      {Array.from({ length: rows.end - rows.start }, (_, offset) => {
        const r = rows.start + offset, i = grid.rowIndex(r);
        return <GridRow key={i} grid={grid} r={r} i={i} />;
      })}
      <SpacerRow height={rows.after} columns={bodyWidth} />
    </tbody>
  </table>;
}
function moveCell(event: KeyboardEvent<HTMLDivElement>, pick: CellPick, range: ReturnType<typeof useCellSelection>["range"], view: Pick<GridView, "rows" | "columns">) {
  const { key, currentTarget } = event;
  if (!key.startsWith('Arrow') || event.metaKey || event.ctrlKey || event.altKey) return;
  event.preventDefault();
  const r = range ? range.r1 + Number(key === 'ArrowDown') - Number(key === 'ArrowUp') : view.rows.start;
  const c = range ? range.c1 + Number(key === 'ArrowRight') - Number(key === 'ArrowLeft') : view.columns.start;
  const cell = currentTarget.querySelector<HTMLElement>(`[data-cell="${r}:${c}"]`);
  if (!cell) return;
  pick.down(r, c, event.shiftKey, false);
  cell.focus();
  cell.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}
export function MappingGrid({ fields, dataset, mapping: workflowMapping, columnFields, onMap, worksheets, copy, notice, headerReview, draft }: {
  fields: readonly Field[]; dataset: Dataset; mapping: Mapping; onMap?: (patch: Patch) => void;
  worksheets?: WorksheetControl; copy?: CopyControl; notice?: MappingNotice; headerReview?: HeaderReview; draft?: { readonly saving?: object }; columnFields?: readonly (string | null)[];
}) {
  const bound = useMemo(() => (columnFields ?? (draft ? dataset.layout?.sheet.columnBindings?.map(binding => binding.fieldId) : undefined))
    ?.flatMap((id, column) => id === null ? [] : [[id, dataset.headers[column]] as const]), [columnFields, dataset, draft]);
  const mapping = bound ? { ...workflowMapping, ...Object.fromEntries(bound) } : workflowMapping;
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const matches = useMemo(() => q ? matchingRows(dataset.headers, dataset.rows, q) : undefined, [dataset.headers, dataset.rows, q]);
  const rowCount = matches?.length ?? dataset.rows.length;
  const columnCount = dataset.headers.length;
  const windowed = dataset.rows.length > 32 || columnCount > 16;
  const columnWidth = Math.min(160, Math.floor(MAX_SCROLL_WIDTH_PX / Math.max(1, columnCount)));
  const [field, setField] = useState<string>();
  const marked = field ? dataset.headers.indexOf(mapping[field] ?? '') : -1;
  const { wrap, onScroll, toTop, toColumn, ...view } = useGridScroll(windowed, columnWidth, { rowCount, columnCount });
  const rowIndex = (index: number) => matches ? matches[index] : index;
  const { toast } = useToasts();
  const { box, pick, clear, range } = useCellSelection({ dataset, matches });
  const updateQuery = (value: string) => {
    clear();
    setQuery(value);
    toTop();
  };
  const copyCells = async () => {
    if (!box) return;
    const cellCount = (box.r1 - box.r0 + 1) * (box.c1 - box.c0 + 1);
    const rows = Array.from({ length: box.r1 - box.r0 + 1 }, (_, offset) => cellsOf(dataset.rows[rowIndex(box.r0 + offset)], box.c0, box.c1 + 1));
    const html = `<table>${rows.map(row => `<tr>${row.map(cell => `<td style="${style(cell)}">${esc(cell.text)}</td>`).join('')}</tr>`).join('')}</table>`;
    const text = rows.map(row => row.map(cell => cell.text).join('\t')).join('\n');
    try { await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]); toast({ tone: 'success', title: `Copied ${cellCount === 1 ? '1 cell' : `${cellCount} cells`}` }); }
    catch { toast({ tone: 'danger', title: "Could not copy the cells" }); }
  };
  return <section aria-label="Preview" onKeyDown={event => {
    if (!onMap || event.target instanceof HTMLInputElement || !(event.metaKey || event.ctrlKey) || event.key !== 'c' || !box) return;
    event.preventDefault();
    void copyCells();
  }}>
    <ColumnsLayout search={{ query, onQuery: updateQuery, onCopy: onMap && box ? () => void copyCells() : undefined }} invalid={headerReview?.invalid} worksheets={worksheets}
      panel={{ fields, dataset, field, copy, notice, saving: draft?.saving !== undefined, competing: headerReview?.competing,
        bindings: { mapping, used: new Set(bound ? bound.map(([, header]) => header) : Object.values(mapping).filter((header): header is string => header !== null)) },
        onMap: onMap && ((key, header) => {
          clear();
          toColumn(dataset.headers.indexOf(header ?? ''));
          onMap({ [key]: header });
        }),
        onField: key => {
          setField(key);
          toColumn(dataset.headers.indexOf(mapping[key] ?? ''));
        } }}>
      <div ref={wrap} tabIndex={0} role="region" aria-label="Worksheet cells" aria-description={notice?.readOnly ? notice.reason : undefined}
        onScroll={windowed ? onScroll : undefined} onKeyDown={event => moveCell(event, pick, range, view)}
        className={`max-h-[min(70vh,640px)] overflow-auto sv2-card border border-ui-stroke ${windowed ? '[overflow-anchor:none]' : ''} ${dsFocus}`}>
        <GridTable grid={{ ...view, dataset, windowed, rowCount, columnWidth, marked, rowIndex, viewport: wrap, pick, query: q, headerReview }} />
      </div>
    </ColumnsLayout></section>;
}
function SpacerRow({ height, columns }: { height: number; columns: number }) {
  return height > 0 && <tr aria-hidden="true"><td colSpan={columns} className="p-0" style={{ height }} /></tr>;
}
function FieldRow({ field, dataset, value, used, on, onOpen, onChange, competing, onClear }: {
  field: Field; dataset: Dataset; value: string | null; used: ReadonlySet<string>;
  on: boolean; onOpen: () => void; onChange?: (header: string | null) => void; competing?: ReadonlyMap<number, string>;
  onClear?: (trigger: HTMLButtonElement | null, popup: HTMLElement | null) => void;
}) {
  const [open, setOpen] = useState(false), pickerId = useId();
  const trigger = useRef<HTMLButtonElement>(null), popup = useRef<HTMLDivElement>(null);
  if (open && !onChange) setOpen(false);
  return <DropdownMenu open={open} onOpenChange={next => {
    if (next && !onChange) return;
    setOpen(next);
    if (next) onOpen();
  }}><DropdownMenuTrigger aria-disabled={!onChange || undefined} render={<button ref={trigger} type="button" aria-label={`${field.label} column, ${value ?? 'not mapped'}`} data-on={on || undefined} data-mapping-field={pickerId}
    className={`${PANEL_ROW} gap-2 ${on ? 'bg-[var(--ds-accent-quiet)]' : 'hover:bg-ui-fill'}`}>
    <span className="min-w-0 truncate">{field.label}</span>
    <span className={`inline-flex min-w-0 items-center gap-1 ds-text-body ${value ? 'text-[color:var(--ds-fg-secondary)]' : 'text-ui-muted'}`}><span className="truncate">{value ?? 'Choose'}</span><ChevronDown aria-hidden className={`${dsIcon.sm} shrink-0`} /></span>
  </button>} />
    <DropdownMenuContent ref={popup} data-mapping-popup={pickerId} finalFocus={interaction => mappingPickerFinalFocus(trigger.current, popup.current, interaction)}
      align="end" className={`min-w-[340px] ${MENU}`}><DropdownMenuGroup><DropdownMenuLabel>{field.label} column</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={value ?? ''} onValueChange={next => {
        if (onClear && next !== '') return;
        if (onChange) onClear?.(trigger.current, popup.current);
        onChange?.(next === '' ? null : next);
      }}>
        {open && dataset.headers.map((header, column) => (header === value || (!onClear && !used.has(header))) && <DropdownMenuRadioItem closeOnClick key={header} value={header}><span className="flex min-w-0 flex-1 items-baseline gap-3">
          <span className="whitespace-nowrap">{header}</span>
          {competing?.has(column) && <span className="shrink-0 text-[color:var(--warning)]">{competing.get(column)}</span>}
          <Grey className="ml-auto truncate">{samplesOf(dataset, column)}</Grey>
        </span></DropdownMenuRadioItem>)}
        <DropdownMenuRadioItem closeOnClick value="">None</DropdownMenuRadioItem>
      </DropdownMenuRadioGroup></DropdownMenuGroup></DropdownMenuContent></DropdownMenu>;
}
const PanelNotice = ({ reason, repair }: MappingNotice) => (reason || repair) && <div className="grid justify-items-start gap-1 px-1.5 pb-2">
  {reason && <Grey className="ds-text-body">{reason}</Grey>}
  {repair && <V2Button ref={keepPanelFocus} onClick={repair}>Set up columns</V2Button>}
</div>;
const CopyAll = ({ count, busy, onCopy }: CopyControl) => count > 1 && <div className="mt-2 flex border-t border-ui-stroke pt-2">
  <V2Button look="plain" disabled={busy} onClick={onCopy}>Use for all {count} worksheets</V2Button>
</div>;
function ColumnsPanel({ fields, dataset, bindings: { mapping, used }, onMap, field, onField, copy, notice, competing, saving }: {
  fields: readonly Field[]; dataset: Dataset; bindings: { mapping: Mapping; used: ReadonlySet<string> }; onMap?: (key: string, header: string | null) => void;
  field?: string; onField: (key: string) => void; copy?: CopyControl; notice?: MappingNotice; saving?: boolean; competing?: ReadonlyMap<number, string> }) {
  const rememberClear = useClearedMappingFocus(mapping);
  const matched = matchedCount(fields, mapping);
  const existing = additionalMappedFields(fields, Object.keys(mapping));
  const showControls = !notice || notice.keepFields, showFieldPickers = onMap && showControls;
  return <aside aria-label="Columns" tabIndex={panelTabIndex(showFieldPickers)} className={`max-h-[min(70vh,640px)] overflow-y-auto sv2-card border border-ui-stroke p-2 ${dsFocus}`}>
    <div className="flex items-baseline justify-between px-1.5 pb-2 pt-1">
      <h3 tabIndex={-1} className="m-0 ds-text-ui font-medium">Columns</h3><Grey className="tabular-nums">{saving ? 'Saving' : `${matched} of ${fields.length}`}</Grey>
    </div>
    {notice && <PanelNotice {...notice} />}
    {[...fields, ...existing].map((item, index) => showFieldPickers
      ? <FieldRow key={item.key} field={item} dataset={dataset} value={mapping[item.key]} used={used}
      competing={competing} on={field === item.key} onOpen={() => onField(item.key)} onClear={index >= fields.length ? (trigger, popup) => rememberClear(item.key, trigger, popup) : undefined}
      onChange={notice ? undefined : header => onMap(item.key, header)} />
      : <div key={item.key} className={PANEL_ROW}><span>{item.label}</span><Grey>{mapping[item.key] ?? 'Not mapped'}</Grey></div>)}
    {showControls && copy && <CopyAll {...copy} />}
  </aside>;
}
function ColumnsLayout({ search, invalid, worksheets, panel, children }: {
  search: SheetSearch; invalid?: string; worksheets?: WorksheetControl; panel: ComponentProps<typeof ColumnsPanel>; children: ReactNode;
}) {
  const { fields, bindings: { mapping }, notice } = panel;
  const readOnly = notice?.readOnly;
  const picker = worksheets && worksheets.items.length > 1 && <WorksheetPicker {...worksheets} total={fields.length} />;
  return <>
    <SheetToolbar {...search} tracks={TOOLBAR_TRACKS[readOnly ? 'readOnly' : 'panel'][picker ? 1 : 0]}>
      {readOnly ? <ReadOnlyColumns fields={fields} existing={additionalMappedFields(fields, Object.keys(mapping))} mapping={mapping} picker={picker} /> : picker}
    </SheetToolbar>
    {invalid && <p role="status" className="mb-2 ds-text-body text-[color:var(--warning)]">{invalid}</p>}
    <div className={readOnly ? undefined : 'grid grid-cols-[minmax(0,1fr)_304px] items-start gap-3'}>
      {children}{!readOnly && <ColumnsPanel {...panel} />}
    </div>
  </>;
}
