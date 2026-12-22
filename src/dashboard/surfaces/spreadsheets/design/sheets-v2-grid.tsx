import { useId, useMemo, useRef, useState, type CSSProperties, type UIEventHandler } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { SearchInput } from '../../../ds/ui.js';
import { dsFocus, dsIcon, dsLayer } from '../../../ds/theme/tokens.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuTrigger } from '../../../ds/primitives/dropdown-menu.js';
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from '../../../ds/primitives/dropdown-menu-selection.js';
import { useToasts } from '../../../ds/primitives/toast-model.js';
import { searchProps, type Field } from './sheets-v2-model.js';
import { additionalMappedFields } from './sheets-v2-library-model.js';
import { mappingPickerFinalFocus, panelTabIndex, useClearedMappingFocus } from './sheets-v2-focus-model.js';
import { matchedCount, PREVIEW_GUTTER_WIDTH, PREVIEW_ROW_HEIGHT, samplesOf, useCellSelection, useGridScroll, type Cell, type CellPick, type Dataset, type Mapping, type previewWindow } from './sheets-v2-dataset-model.js';
import { MENU } from './sheets-v2-menu.js';
import { Grey, Picker, V2Button } from './sheets-v2-ui.js';
type Patch = Record<string, string | null>;
const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const MAX_SCROLL_WIDTH_PX = 16_000_000;
const style = (cell: Cell) => `${cell.fill ? `background:${cell.fill};` : ''}${cell.align ? `text-align:${cell.align};` : ''}`;
const Highlight = ({ text, query }: { text: string; query: string }) => {
  const at = query ? text.toLowerCase().indexOf(query) : -1;
  return at < 0 ? <>{text}</> : <>{text.slice(0, at)}<mark className="rounded-sm bg-[color-mix(in_srgb,var(--ds-fg)_22%,transparent)] text-inherit">{text.slice(at, at + query.length)}</mark>{text.slice(at + query.length)}</>;
};
type PreviewWindow = ReturnType<typeof previewWindow>;
type HeaderReview = Readonly<{ original: readonly string[]; competing?: ReadonlyMap<number, string>; invalid?: string }>;
type GridView = Readonly<{ dataset: Dataset; windowed: boolean; rowCount: number; columnWidth: number; columns: PreviewWindow; rows: PreviewWindow; marked: number;
  rowIndex: (index: number) => number; heads: { current: (HTMLTableCellElement | null)[] }; viewport: { current: HTMLDivElement | null }; pick: CellPick; query: string; headerReview?: HeaderReview }>;
function GridHead({ grid: { windowed, columns, marked, heads, headerReview }, headers }: { grid: GridView; headers: readonly string[] }) {
  return <thead className={`sticky top-0 ${dsLayer.sticky} bg-ui-table`}><tr aria-rowindex={windowed ? 1 : undefined}><th className={`w-9 px-2 py-1.5 ${headerReview?.competing?.size ? 'h-12' : ''}`} />
    {columns.before > 0 && <th aria-hidden="true" />}
    {headers.map((header, offset) => {
      const c = columns.start + offset;
      const original = headerReview?.original[c] ?? header;
      const trimmed = original.trim();
      const label = trimmed ? original + header.slice(trimmed.length) : header;
      const issue = headerReview?.competing?.get(c);
      return <th key={header} ref={windowed ? undefined : element => { heads.current[c] = element; }} scope="col" data-marked={c === marked || undefined}
        aria-colindex={windowed ? c + 2 : undefined} title={original || header}
        className="whitespace-nowrap px-2.5 py-1.5 text-left align-top ds-text-meta font-medium text-ui-muted">
        <span className={windowed ? 'block truncate whitespace-pre' : 'whitespace-pre'}>{label}</span>
        {issue && <span className="block truncate text-[color:var(--warning)]">{issue}</span>}
      </th>;
    })}
    {columns.after > 0 && <th aria-hidden="true" />}
  </tr></thead>;
}
function GridRow({ grid: { windowed, columns, marked, dataset, viewport, pick, query }, r, i }: { grid: GridView; r: number; i: number }) {
  const line = 'border-t border-ui-stroke', gap = <td aria-hidden="true" className={line} />;
  return <tr {...windowed ? { 'aria-rowindex': r + 2, style: { height: PREVIEW_ROW_HEIGHT } } : { className: line }}>
    <td className={`px-2 text-right ds-text-meta tabular-nums text-ui-muted ${windowed ? line : 'py-1'}`}>{i + 1}</td>
    {columns.before > 0 && gap}
    {dataset.rows[i].slice(columns.start, columns.end).map((cell, offset) => {
      const c = columns.start + offset, on = pick.inside(r, c);
      return <td key={c} onMouseDown={event => {
        const container = viewport.current;
        if (event.button === 0 && container?.tabIndex === 0) {
          event.preventDefault();
          container.focus({ preventScroll: true });
        }
        pick.down(r, c, event.shiftKey);
      }} onMouseEnter={() => pick.enter(r, c)}
        {...windowed && { 'aria-colindex': c + 2, title: cell.text }}
        style={on ? { boxShadow: pick.edge(r, c) } : cell.fill ? { '--sv2-fill': cell.fill } as CSSProperties : undefined}
        data-selected={on || undefined} data-marked={c === marked || undefined} data-fill={cell.fill && !on ? '' : undefined}
        className={`whitespace-nowrap px-2.5 ${windowed ? `truncate ${line}` : 'py-1'} ${cell.align === 'right' ? 'text-right tabular-nums' : ''}`}><Highlight text={cell.text} query={query} /></td>;
    })}
    {columns.after > 0 && gap}
  </tr>;
}
function GridTable({ grid }: { grid: GridView }) {
  const { dataset, windowed, rowCount, columnWidth, columns, rows } = grid;
  const columnCount = dataset.headers.length, headers = dataset.headers.slice(columns.start, columns.end);
  const bodyWidth = 1 + headers.length + Number(columns.before > 0) + Number(columns.after > 0);
  return <table {...windowed && { 'aria-rowcount': Math.max(1, rowCount) + 1, 'aria-colcount': columnCount + 1, style: { width: PREVIEW_GUTTER_WIDTH + columnCount * columnWidth } }}
    className={`sv2-grid select-none ds-text-body ${windowed ? 'min-w-full table-fixed border-separate border-spacing-0' : 'w-full border-collapse'}`}>
    {windowed && <colgroup><col style={{ width: PREVIEW_GUTTER_WIDTH }} />
      {columns.before > 0 && <col style={{ width: columns.before }} />}
      {headers.map(header => <col key={header} style={{ width: columnWidth }} />)}
      {columns.after > 0 && <col style={{ width: columns.after }} />}
    </colgroup>}
    <GridHead grid={grid} headers={headers} />
    <tbody>
      {rowCount === 0 && <tr aria-rowindex={windowed ? 2 : undefined}><td /><td colSpan={Math.max(bodyWidth - 1, 1)} className="px-2.5 py-2 text-ui-muted">
        <span className={windowed ? 'sticky left-2.5 inline-block whitespace-nowrap' : undefined}>No rows match.</span>
      </td></tr>}
      <SpacerRow height={rows.before} columns={bodyWidth} />
      {rows.before > 0 && rows.start % 2 === 0 && <tr aria-hidden="true" hidden />}
      {Array.from({ length: rows.end - rows.start }, (_, offset) => {
        const r = rows.start + offset, i = grid.rowIndex(r);
        return <GridRow key={i} grid={grid} r={r} i={i} />;
      })}
      <SpacerRow height={rows.after} columns={bodyWidth} />
    </tbody>
  </table>;
}
function gridViewportProps(windowed: boolean, saved: boolean, canMap: boolean, onScroll: UIEventHandler<HTMLDivElement>) {
  const focusable = saved || windowed || !canMap;
  return {
    ...focusable && { tabIndex: 0, role: 'region', 'aria-label': 'Worksheet cells' },
    onScroll: windowed ? onScroll : undefined,
    className: `max-h-[min(70vh,640px)] overflow-auto sv2-card border border-ui-stroke ${windowed ? '[overflow-anchor:none]' : ''} ${focusable ? dsFocus : ''}`,
  };
}
export function MappingGrid({ fields, dataset, mapping: workflowMapping, columnFields, onMap, worksheets, copy, notice, headerReview, saved = false }: {
  fields: readonly Field[]; dataset: Dataset; mapping: Mapping; onMap?: (patch: Patch) => void;
  worksheets?: WorksheetControl; copy?: CopyControl; notice?: MappingNotice; headerReview?: HeaderReview; saved?: boolean; columnFields?: readonly (string | null)[];
}) {
  const bound = useMemo(() => (columnFields ?? (saved ? dataset.layout?.sheet.columnBindings?.map(binding => binding.fieldId) : undefined))
    ?.flatMap((id, column) => id === null ? [] : [[id, dataset.headers[column]] as const]), [columnFields, dataset, saved]);
  const mapping = bound ? { ...workflowMapping, ...Object.fromEntries(bound) } : workflowMapping;
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!q) return undefined;
    const indices: number[] = [];
    dataset.rows.forEach((row, index) => { if (row.some(cell => cell.text.toLowerCase().includes(q))) indices.push(index); });
    return indices;
  }, [dataset.rows, q]);
  const rowCount = matches?.length ?? dataset.rows.length;
  const columnCount = dataset.headers.length;
  const windowed = dataset.rows.length > 32 || columnCount > 16;
  const columnWidth = Math.min(160, Math.floor(MAX_SCROLL_WIDTH_PX / Math.max(1, columnCount)));
  const [field, setField] = useState<string>();
  const marked = field ? dataset.headers.indexOf(mapping[field] ?? '') : -1;
  const { wrap, onScroll, toTop, toColumn, ...view } = useGridScroll(windowed, columnWidth, { rowCount, columnCount });
  const rowIndex = (index: number) => matches ? matches[index] : index;
  const { toast } = useToasts();
  const { box, pick, clear } = useCellSelection({ dataset, matches });
  const updateQuery = (value: string) => {
    clear();
    setQuery(value);
    toTop();
  };
  const copyCells = async () => {
    if (!box) return;
    const cellCount = (box.r1 - box.r0 + 1) * (box.c1 - box.c0 + 1);
    const rows = Array.from({ length: box.r1 - box.r0 + 1 }, (_, offset) => dataset.rows[rowIndex(box.r0 + offset)].slice(box.c0, box.c1 + 1));
    const html = `<table>${rows.map(row => `<tr>${row.map(cell => `<td style="${style(cell)}">${esc(cell.text)}</td>`).join('')}</tr>`).join('')}</table>`;
    const text = rows.map(row => row.map(cell => cell.text).join('\t')).join('\n');
    try { await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]); toast({ tone: 'success', title: `Copied ${cellCount === 1 ? '1 cell' : `${cellCount} cells`}` }); }
    catch { toast({ tone: 'danger', title: "Couldn't copy the cells" }); }
  };
  return <section aria-label="Preview" onKeyDown={event => {
    if (!onMap || event.target instanceof HTMLInputElement || !(event.metaKey || event.ctrlKey) || event.key !== 'c' || !box) return;
    event.preventDefault();
    void copyCells();
  }}>
    <div className="ds-toolbar-row mb-3 flex items-center gap-2">
      <SearchInput aria-label="Search this sheet" placeholder="Search this sheet" {...searchProps(query, updateQuery)} className="w-[280px]" />
      {onMap && box && <V2Button onClick={() => void copyCells()}>Copy</V2Button>}
    </div>
    {headerReview?.invalid && <p role="status" className="mb-2 ds-text-body text-[color:var(--warning)]">{headerReview.invalid}</p>}
    <div className="grid grid-cols-[minmax(0,1fr)_304px] items-start gap-3">
      <div ref={wrap} {...gridViewportProps(windowed, saved, Boolean(onMap), onScroll)}>
        <GridTable grid={{ ...view, dataset, windowed, rowCount, columnWidth, marked, rowIndex, viewport: wrap, pick, query: q, headerReview }} />
      </div>
      <ColumnsPanel fields={fields} dataset={dataset} bindings={{ mapping,
        used: new Set(bound ? bound.map(([, header]) => header) : Object.values(mapping).filter((header): header is string => header !== null)) }} onMap={onMap && ((key, header) => {
        clear();
        toColumn(dataset.headers.indexOf(header ?? ''));
        onMap({ [key]: header });
      })} field={field} onField={key => {
        setField(key);
        toColumn(dataset.headers.indexOf(mapping[key] ?? ''));
      }} worksheets={worksheets} copy={copy} notice={notice} competing={headerReview?.competing} />
    </div></section>;
}
function SpacerRow({ height, columns }: { height: number; columns: number }) {
  return height > 0 && <tr aria-hidden="true"><td colSpan={columns} className="p-0" style={{ height }} /></tr>;
}
type MappingNotice = { reason: string; repair?: () => void; keepFields?: boolean };
const PANEL_ROW = `flex min-h-8 w-full items-center justify-between rounded-md pl-2 pr-1 text-left ds-text-ui ${dsFocus}`;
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
    className={`${PANEL_ROW} gap-2 ${on ? 'bg-[var(--ds-accent-quiet)]' : 'hover:bg-ui-hover'}`}>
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
interface WorksheetControl { items: readonly { name: string; matched: number }[]; current: string; onSelect: (name: string) => void }
interface CopyControl { count: number; busy: boolean; onCopy: () => void }
function WorksheetItem({ item, current, total, onPick }: { item: { name: string; matched: number }; current: string; total: number; onPick: () => void }) {
  const selected = item.name === current;
  return <li><button type="button" aria-current={selected || undefined} onClick={onPick}
    className={`${PANEL_ROW} gap-3 hover:bg-ui-hover ${selected ? 'bg-ui-hover' : ''}`}>
    <span className="min-w-0 truncate">{item.name}</span>
    <span className="inline-flex shrink-0 items-center gap-2"><Grey className={`tabular-nums ${item.matched < total ? 'text-[color:var(--warning)]' : ''}`}>{item.matched} of {total}</Grey>
      <span className={`${dsIcon.md} inline-flex`}>{selected && <Check aria-hidden className={dsIcon.md} />}</span></span>
  </button></li>;
}
function keepPanelFocus(button: HTMLButtonElement | null) {
  const heading = button?.closest('aside')?.querySelector<HTMLElement>('h3');
  return () => { if (button !== null && document.activeElement === button) heading?.focus(); };
}
function ColumnsPanel({ fields, dataset, bindings: { mapping, used }, onMap, field, onField, worksheets, copy, notice, competing }: {
  fields: readonly Field[]; dataset: Dataset; bindings: { mapping: Mapping; used: ReadonlySet<string> }; onMap?: (key: string, header: string | null) => void;
  field?: string; onField: (key: string) => void; worksheets?: WorksheetControl; copy?: CopyControl; notice?: MappingNotice; competing?: ReadonlyMap<number, string> }) {
  const [listing, setListing] = useState(false);
  const [query, setQuery] = useState('');
  const rememberClear = useClearedMappingFocus(mapping);
  const matched = matchedCount(fields, mapping), partial = (count: number) => count < fields.length;
  const current = worksheets?.items.find(item => item.name === worksheets.current);
  const close = () => { setListing(false); setQuery(''); };
  const existing = additionalMappedFields(fields, Object.keys(mapping));
  const showControls = !notice || notice.keepFields, showFieldPickers = onMap && showControls;
  return <aside aria-label="Columns" tabIndex={panelTabIndex(showFieldPickers)} className={`max-h-[min(70vh,640px)] overflow-y-auto sv2-card border border-ui-stroke p-2 ${dsFocus}`} onKeyDown={event => { if (event.key === 'Escape' && listing) { event.stopPropagation(); close(); } }}>
    {worksheets && worksheets.items.length > 1 && <div className="pb-2"><Picker aria-label="Worksheet" aria-expanded={listing} className="w-full" onClick={() => listing ? close() : setListing(true)}>
      {current && partial(current.matched) && <span aria-hidden className="mr-1.5 inline-block size-1.5 rounded-full align-middle bg-[var(--warning)]" />}{worksheets.current}</Picker></div>}
    {listing && worksheets ? <>
      <SearchInput aria-label="Find a worksheet" placeholder="Find a worksheet" {...searchProps(query, setQuery)} />
      <ul aria-label="Worksheets" className="mt-1">{worksheets.items.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase())).map(item =>
        <WorksheetItem key={item.name} item={item} current={worksheets.current} total={fields.length} onPick={() => { worksheets.onSelect(item.name); close(); }} />)}</ul>
    </> : <>
      <div className="flex items-baseline justify-between px-1.5 pb-2 pt-1"><h3 tabIndex={-1} className="m-0 ds-text-ui font-medium">Columns</h3><Grey className="tabular-nums">{matched} of {fields.length}</Grey></div>
      {notice && (notice.reason || notice.repair) && <div className="grid gap-1 px-1.5 pb-2">
        <Grey className="ds-text-body">{notice.reason}</Grey>
        {notice.repair && <V2Button ref={keepPanelFocus} look="plain" onClick={notice.repair}>Set up column mapping</V2Button>}
      </div>}
      {[...fields, ...existing].filter(item => showFieldPickers || mapping[item.key]).map((item, index) => showFieldPickers ? <FieldRow key={item.key} field={item} dataset={dataset} value={mapping[item.key]} used={used}
        competing={competing} on={field === item.key} onOpen={() => onField(item.key)} onClear={index >= fields.length ? (trigger, popup) => rememberClear(item.key, trigger, popup) : undefined}
        onChange={notice ? undefined : header => onMap(item.key, header)} />
        : <div key={item.key} className={PANEL_ROW}><span>{item.label}</span><Grey>{mapping[item.key]}</Grey></div>)}
      {!showFieldPickers && matched < fields.length && <Grey className="block px-2 py-1 ds-text-body">Not mapped: {fields.filter(item => !mapping[item.key]).map(item => item.label).join(', ')}</Grey>}
      {showControls && copy && copy.count > 1 && <div className="mt-2 flex border-t border-ui-stroke pt-2"><V2Button look="plain" disabled={copy.busy} onClick={copy.onCopy}>Use for all {copy.count} worksheets</V2Button></div>}
    </>}
  </aside>;
}
