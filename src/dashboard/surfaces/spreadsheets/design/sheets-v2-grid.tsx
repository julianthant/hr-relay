import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { SearchInput, dsFocus, dsIcon, dsLayer, useToasts } from '../../../ds/ui.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuTrigger } from '../../../ds/primitives/dropdown-menu.js';
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from '../../../ds/primitives/dropdown-menu-selection.js';
import { matchedCount, previewWindow, PREVIEW_GUTTER_WIDTH, PREVIEW_ROW_HEIGHT, samplesOf, type Cell, type Dataset, type Field, type Mapping } from './sheets-v2-model.js';
import { Grey, Picker, V2Button } from './sheets-v2-ui.js';
import { MENU } from './sheets-v2-menu.js';

type Range = { r0: number; c0: number; r1: number; c1: number };
type Patch = Record<string, string | null>;
const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const style = (cell: Cell) => `${cell.fill ? `background:${cell.fill};` : ''}${cell.align ? `text-align:${cell.align};` : ''}`;

/** One field in the Columns panel: its name left, its column (or "Choose") right; opening it marks the field and its column. */
function FieldRow({ field, dataset, value, used, on, onOpen, onChange }: { field: Field; dataset: Dataset; value: string | null; used: ReadonlySet<string>; on: boolean; onOpen: () => void; onChange: (header: string | null) => void }) {
  const [open, setOpen] = useState(false);
  return <DropdownMenu onOpenChange={next => { setOpen(next); if (next) onOpen(); }}><DropdownMenuTrigger render={<button type="button" aria-label={`${field.label} column, ${value ?? 'not mapped'}`} data-on={on || undefined}
    className={`flex min-h-8 w-full items-center justify-between gap-2 rounded-md pl-2 pr-1 text-left ds-text-ui ${on ? 'bg-[var(--ds-accent-quiet)]' : 'hover:bg-ui-hover'} ${dsFocus}`}>
    <span className="min-w-0 truncate">{field.label}</span>
    <span className={`inline-flex min-w-0 items-center gap-1 ds-text-body ${value ? 'text-[color:var(--ds-fg-secondary)]' : 'text-ui-muted'}`}><span className="truncate">{value ?? 'Choose'}</span><ChevronDown aria-hidden className={`${dsIcon.sm} shrink-0`} /></span>
  </button>} />
    <DropdownMenuContent align="end" className={`min-w-[340px] ${MENU}`}><DropdownMenuGroup><DropdownMenuLabel>{field.label} column</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={value ?? ''} onValueChange={next => onChange(next === '' ? null : next)}>
        {open && dataset.headers.map((header, column) => (header === value || !used.has(header)) && <DropdownMenuRadioItem closeOnClick key={header} value={header}><span className="flex min-w-0 flex-1 items-baseline justify-between gap-4"><span className="whitespace-nowrap">{header}</span><Grey className="truncate">{samplesOf(dataset, column)}</Grey></span></DropdownMenuRadioItem>)}
        <DropdownMenuRadioItem closeOnClick value="">None</DropdownMenuRadioItem>
      </DropdownMenuRadioGroup></DropdownMenuGroup>
    </DropdownMenuContent></DropdownMenu>;
}

/** Each worksheet with how many of the fields it has a column for. */
export interface WorksheetControl { items: readonly { name: string; matched: number }[]; current: string; onSelect: (name: string) => void }
/** "Use for all N worksheets": N counts the worksheets with this one's headers, this one included. */
export interface CopyControl { count: number; busy: boolean; onCopy: () => void }

/** Beside the grid: the worksheet control at the top, then every field with its column, then Use for all. The worksheet control
 * swaps the fields for the worksheet list until one is picked. */
function ColumnsPanel({ fields, dataset, mapping, onMap, field, onField, worksheets, copy }: { fields: readonly Field[]; dataset: Dataset; mapping: Mapping; onMap: (patch: Patch) => void;
  field?: string; onField: (key: string) => void; worksheets?: WorksheetControl; copy?: CopyControl }) {
  const [listing, setListing] = useState(false);
  const [query, setQuery] = useState('');
  const matched = matchedCount(fields, mapping), partial = (count: number) => count < fields.length;
  const current = worksheets?.items.find(item => item.name === worksheets.current);
  const close = () => { setListing(false); setQuery(''); };
  const used = new Set(Object.values(mapping).filter((header): header is string => !!header));
  return <aside aria-label="Columns" className="sv2-card border border-ui-stroke p-2" onKeyDown={event => { if (event.key === 'Escape' && listing) { event.stopPropagation(); close(); } }}>
    {worksheets && worksheets.items.length > 1 && <div className="pb-2"><Picker aria-label="Worksheet" aria-expanded={listing} className="w-full" onClick={() => listing ? close() : setListing(true)}>
      {current && partial(current.matched) && <span aria-hidden className="mr-1.5 inline-block size-1.5 rounded-full align-middle bg-[var(--warning)]" />}{worksheets.current}</Picker></div>}
    {listing && worksheets ? <>
      <SearchInput aria-label="Find a worksheet" placeholder="Find a worksheet" value={query} onChange={event => setQuery(event.target.value)} onClear={() => setQuery('')} />
      <ul aria-label="Worksheets" className="mt-1">{worksheets.items.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase())).map(item => <li key={item.name}>
        <button type="button" aria-current={item.name === worksheets.current || undefined} onClick={() => { worksheets.onSelect(item.name); close(); }}
          className={`flex min-h-8 w-full items-center justify-between gap-3 rounded-md pl-2 pr-1 text-left ds-text-ui hover:bg-ui-hover ${item.name === worksheets.current ? 'bg-ui-hover' : ''} ${dsFocus}`}>
          <span className="min-w-0 truncate">{item.name}</span>
          <span className="inline-flex shrink-0 items-center gap-2"><Grey className={`tabular-nums ${partial(item.matched) ? 'text-[color:var(--warning)]' : ''}`}>{item.matched} of {fields.length}</Grey>
            <span className={`${dsIcon.md} inline-flex`}>{item.name === worksheets.current && <Check aria-hidden className={dsIcon.md} />}</span></span>
        </button></li>)}</ul>
    </> : <>
      <div className="flex items-baseline justify-between px-1.5 pb-2 pt-1"><h3 className="m-0 ds-text-ui font-medium">Columns</h3><Grey className="tabular-nums">{matched} of {fields.length}</Grey></div>
      {fields.map(item => <FieldRow key={item.key} field={item} dataset={dataset} value={mapping[item.key]} used={used} on={field === item.key} onOpen={() => onField(item.key)}
        onChange={header => onMap({ [item.key]: header })} />)}
      {copy && copy.count > 1 && <div className="mt-2 flex border-t border-ui-stroke pt-2"><V2Button look="plain" disabled={copy.busy} onClick={copy.onCopy}>Use for all {copy.count} worksheets</V2Button></div>}
    </>}
  </aside>;
}

const Highlight = ({ text, query }: { text: string; query: string }) => {
  const at = query ? text.toLowerCase().indexOf(query) : -1;
  return at < 0 ? <>{text}</> : <>{text.slice(0, at)}<mark className="rounded-sm bg-[color-mix(in_srgb,var(--ds-fg)_22%,transparent)] text-inherit">{text.slice(at, at + query.length)}</mark>{text.slice(at + query.length)}</>;
};

/** The sheet beside its Columns panel; picking a field marks its column and scrolls the grid to it. */
export function MappingGrid({ fields, dataset, mapping, onMap, worksheets, copy }: { fields: readonly Field[]; dataset: Dataset; mapping: Mapping; onMap: (patch: Patch) => void; worksheets?: WorksheetControl; copy?: CopyControl }) {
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
  // Keep even a very wide admitted CSV within the browser's scrollable layout range.
  const columnWidth = Math.min(160, Math.floor(16_000_000 / Math.max(1, columnCount)));
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [viewportWidth, setViewportWidth] = useState(1024);
  const rows = windowed ? previewWindow(rowCount, scroll.top, 640, PREVIEW_ROW_HEIGHT) : { start: 0, end: rowCount, before: 0, after: 0 };
  const columns = previewWindow(columnCount, windowed ? scroll.left : 0, windowed ? viewportWidth : columnCount * columnWidth, columnWidth);
  const headers = dataset.headers.slice(columns.start, columns.end);
  const bodyWidth = 1 + headers.length + Number(columns.before > 0) + Number(columns.after > 0);
  const wrap = useRef<HTMLDivElement>(null), heads = useRef<(HTMLTableCellElement | null)[]>([]);
  const rowIndex = (index: number) => matches ? matches[index] : index;
  const { toast } = useToasts();
  const [selection, setSelection] = useState<Range>();
  const updateQuery = (value: string) => {
    setSelection(undefined);
    setQuery(value);
    if (wrap.current) wrap.current.scrollTop = 0;
    setScroll(current => ({ ...current, top: 0 }));
  };
  const [dragging, setDragging] = useState(false);
  const [field, setField] = useState<string>();
  const marked = field ? dataset.headers.indexOf(mapping[field] ?? '') : -1;
  useLayoutEffect(() => {
    const box = wrap.current;
    if (!windowed || !box) return;
    const measure = () => { if (box.clientWidth > 0) setViewportWidth(box.clientWidth); };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(box);
    return () => observer.disconnect();
  }, [windowed]);
  useLayoutEffect(() => {
    const box = wrap.current;
    if (!box || marked < 0) return;
    if (windowed) {
      box.scrollLeft = Math.max(0, PREVIEW_GUTTER_WIDTH + marked * columnWidth - (box.clientWidth - columnWidth) / 2);
      setScroll(current => ({ ...current, left: box.scrollLeft }));
    } else {
      const head = heads.current[marked];
      if (head) box.scrollLeft = head.offsetLeft - (box.clientWidth - head.offsetWidth) / 2;
    }
  }, [columnWidth, marked, windowed]);
  useEffect(() => { const up = () => setDragging(false); window.addEventListener('mouseup', up); return () => window.removeEventListener('mouseup', up); }, []);
  const box = selection && { r0: Math.min(selection.r0, selection.r1), r1: Math.max(selection.r0, selection.r1), c0: Math.min(selection.c0, selection.c1), c1: Math.max(selection.c0, selection.c1) };
  const inside = (row: number, column: number) => !!box && row >= box.r0 && row <= box.r1 && column >= box.c0 && column <= box.c1;
  const cellCount = box ? (box.r1 - box.r0 + 1) * (box.c1 - box.c0 + 1) : 0;
  // The selection is the neutral menu-hover fill with a 1px outline on the range's outer edges.
  const edge = (row: number, column: number) => !box || !inside(row, column) ? undefined : [row === box.r0 && 'inset 0 1px 0 0', row === box.r1 && 'inset 0 -1px 0 0', column === box.c0 && 'inset 1px 0 0 0', column === box.c1 && 'inset -1px 0 0 0'].filter(Boolean).map(part => `${part} var(--ui-muted)`).join(', ') || undefined;
  const copyCells = async () => {
    if (!box) return;
    const rows = Array.from({ length: Math.min(rowCount, box.r1 + 1) - box.r0 }, (_, offset) => dataset.rows[rowIndex(box.r0 + offset)].slice(box.c0, box.c1 + 1));
    const html = `<table>${rows.map(row => `<tr>${row.map(cell => `<td style="${style(cell)}">${esc(cell.text)}</td>`).join('')}</tr>`).join('')}</table>`;
    const text = rows.map(row => row.map(cell => cell.text).join('\t')).join('\n');
    try { await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]); toast({ tone: 'success', title: `Copied ${cellCount === 1 ? '1 cell' : `${cellCount} cells`}` }); }
    catch { toast({ tone: 'danger', title: "Couldn't copy the cells" }); }
  };
  return <section aria-label="Preview" onKeyDown={event => {
    if (event.target instanceof HTMLInputElement || !(event.metaKey || event.ctrlKey) || event.key !== 'c' || !box) return;
    event.preventDefault();
    void copyCells();
  }}>
    <div className="ds-toolbar-row mb-2 flex items-center gap-2">
      <SearchInput aria-label="Search this sheet" placeholder="Search this sheet" value={query} onChange={event => updateQuery(event.target.value)} onClear={() => updateQuery('')} className="min-w-0 flex-1" />
      {box && <V2Button onClick={() => void copyCells()}>Copy</V2Button>}
    </div>
    <div className="grid grid-cols-[minmax(0,1fr)_304px] items-start gap-3">
      <div ref={wrap} tabIndex={windowed ? 0 : undefined} role={windowed ? 'region' : undefined} aria-label={windowed ? 'Worksheet cells' : undefined}
        onScroll={windowed ? event => setScroll({ top: event.currentTarget.scrollTop, left: event.currentTarget.scrollLeft }) : undefined}
        className={`max-h-[min(70vh,640px)] overflow-auto sv2-card border border-ui-stroke ${windowed ? `[overflow-anchor:none] ${dsFocus}` : ''}`}>
        <table aria-rowcount={windowed ? Math.max(1, rowCount) + 1 : undefined} aria-colcount={windowed ? columnCount + 1 : undefined}
          style={windowed ? { width: PREVIEW_GUTTER_WIDTH + columnCount * columnWidth } : undefined}
          className={`sv2-grid select-none ds-text-body ${windowed ? 'min-w-full table-fixed border-separate border-spacing-0' : 'w-full border-collapse'}`}>
          {windowed && <colgroup><col style={{ width: PREVIEW_GUTTER_WIDTH }} />
            {columns.before > 0 && <col style={{ width: columns.before }} />}
            {headers.map(header => <col key={header} style={{ width: columnWidth }} />)}
            {columns.after > 0 && <col style={{ width: columns.after }} />}
          </colgroup>}
          <thead className={`sticky top-0 ${dsLayer.sticky} bg-ui-table`}><tr aria-rowindex={windowed ? 1 : undefined}><th className="w-9 px-2 py-1.5" />
            {columns.before > 0 && <th aria-hidden="true" />}
            {headers.map((header, offset) => {
              const c = columns.start + offset;
              return <th key={header} ref={windowed ? undefined : element => { heads.current[c] = element; }} scope="col" data-marked={c === marked || undefined}
                aria-colindex={windowed ? c + 2 : undefined} title={windowed ? header : undefined}
                className={`whitespace-nowrap px-2.5 py-1.5 text-left ds-text-meta font-medium text-ui-muted ${windowed ? 'truncate' : ''}`}>{header}</th>;
            })}
            {columns.after > 0 && <th aria-hidden="true" />}
          </tr></thead>
          <tbody>
            {rowCount === 0 && <tr aria-rowindex={windowed ? 2 : undefined}><td /><td colSpan={Math.max(bodyWidth - 1, 1)} className="px-2.5 py-2 text-ui-muted">
              <span className={windowed ? 'sticky left-2.5 inline-block whitespace-nowrap' : undefined}>No rows match.</span>
            </td></tr>}
            {rows.before > 0 && <SpacerRow height={rows.before} columns={bodyWidth} />}
            {rows.before > 0 && rows.start % 2 === 0 && <tr aria-hidden="true" hidden />}
            {Array.from({ length: rows.end - rows.start }, (_, offset) => {
              const r = rows.start + offset, i = rowIndex(r);
              return <tr key={i} aria-rowindex={windowed ? r + 2 : undefined} style={windowed ? { height: PREVIEW_ROW_HEIGHT } : undefined} className={windowed ? undefined : 'border-t border-ui-stroke'}>
                <td className={`px-2 text-right ds-text-meta tabular-nums text-ui-muted ${windowed ? 'border-t border-ui-stroke' : 'py-1'}`}>{i + 1}</td>
                {columns.before > 0 && <td aria-hidden="true" className="border-t border-ui-stroke" />}
                {dataset.rows[i].slice(columns.start, columns.end).map((cell, offset) => {
                  const c = columns.start + offset, on = inside(r, c);
                  return <td key={c} onMouseDown={event => { setDragging(true); setSelection(event.shiftKey && selection ? { ...selection, r1: r, c1: c } : { r0: r, c0: c, r1: r, c1: c }); }} onMouseEnter={() => { if (dragging) setSelection(current => current && { ...current, r1: r, c1: c }); }}
                    aria-colindex={windowed ? c + 2 : undefined} title={windowed ? cell.text : undefined}
                    style={on ? { boxShadow: edge(r, c) } : cell.fill ? { '--sv2-fill': cell.fill } as CSSProperties : undefined} data-selected={on || undefined} data-marked={c === marked || undefined} data-fill={cell.fill && !on ? '' : undefined}
                    className={`whitespace-nowrap px-2.5 ${windowed ? 'truncate border-t border-ui-stroke' : 'py-1'} ${cell.align === 'right' ? 'text-right tabular-nums' : ''}`}><Highlight text={cell.text} query={q} /></td>;
                })}
                {columns.after > 0 && <td aria-hidden="true" className="border-t border-ui-stroke" />}
              </tr>;
            })}
            {rows.after > 0 && <SpacerRow height={rows.after} columns={bodyWidth} />}
          </tbody>
        </table>
      </div>
      <ColumnsPanel fields={fields} dataset={dataset} mapping={mapping} onMap={patch => { setSelection(undefined); onMap(patch); }} field={field} onField={setField} worksheets={worksheets} copy={copy} />
    </div>
  </section>;
}

function SpacerRow({ height, columns }: { height: number; columns: number }) {
  return <tr aria-hidden="true"><td colSpan={columns} className="p-0" style={{ height }} /></tr>;
}
