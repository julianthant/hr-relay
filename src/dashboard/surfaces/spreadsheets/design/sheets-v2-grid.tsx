import { useMemo, useState, type CSSProperties, type UIEventHandler } from 'react';
import { SearchInput } from '../../../ds/ui.js';
import { dsFocus, dsLayer } from '../../../ds/theme/tokens.js';
import { useToasts } from '../../../ds/primitives/toast-model.js';
import { searchProps, type Field } from './sheets-v2-model.js';
import { PREVIEW_GUTTER_WIDTH, PREVIEW_ROW_HEIGHT, useCellSelection, useGridScroll, type Cell, type CellPick, type Dataset, type Mapping, type previewWindow } from './sheets-v2-dataset-model.js';
import { V2Button } from './sheets-v2-ui.js';
import { ColumnsPanel, type CopyControl, type MappingNotice, type WorksheetControl } from './sheets-v2-columns.js';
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

function gridViewportProps(windowed: boolean, focusable: boolean, onScroll: UIEventHandler<HTMLDivElement>) {
  return {
    ...focusable && { tabIndex: 0, role: 'region', 'aria-label': 'Worksheet cells' },
    onScroll: windowed ? onScroll : undefined,
    className: `max-h-[min(70vh,640px)] overflow-auto sv2-card border border-ui-stroke ${windowed ? '[overflow-anchor:none]' : ''} ${focusable ? dsFocus : ''}`,
  };
}

export function MappingGrid({ fields, dataset, mapping, onMap, worksheets, copy, notice, headerReview, saved = false }: {
  fields: readonly Field[]; dataset: Dataset; mapping: Mapping; onMap?: (patch: Patch) => void; worksheets?: WorksheetControl; copy?: CopyControl; notice?: MappingNotice; headerReview?: HeaderReview; saved?: boolean;
}) {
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
  const focusable = saved || windowed || !onMap;
  const columnWidth = Math.min(160, Math.floor(MAX_SCROLL_WIDTH_PX / Math.max(1, columnCount)));
  const [field, setField] = useState<string>();
  const marked = field ? dataset.headers.indexOf(mapping[field] ?? '') : -1;
  const { wrap, onScroll, toTop, toColumn, ...view } = useGridScroll(windowed, columnWidth, { rowCount, columnCount });
  const rowIndex = (index: number) => matches ? matches[index] : index;
  const { toast } = useToasts();
  const { box, pick, clear } = useCellSelection();
  const updateQuery = (value: string) => {
    clear();
    setQuery(value);
    toTop();
  };
  const copyCells = async () => {
    if (!box) return;
    const cellCount = (box.r1 - box.r0 + 1) * (box.c1 - box.c0 + 1);
    const rows = Array.from({ length: Math.min(rowCount, box.r1 + 1) - box.r0 }, (_, offset) => dataset.rows[rowIndex(box.r0 + offset)].slice(box.c0, box.c1 + 1));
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
    <div className="ds-toolbar-row mb-2 flex items-center gap-2">
      <SearchInput aria-label="Search this sheet" placeholder="Search this sheet" {...searchProps(query, updateQuery)} className="min-w-0 flex-1" />
      {onMap && box && <V2Button onClick={() => void copyCells()}>Copy</V2Button>}
    </div>
    {headerReview?.invalid && <p role="status" className="mb-2 ds-text-body text-[color:var(--warning)]">{headerReview.invalid}</p>}
    <div className="grid grid-cols-[minmax(0,1fr)_304px] items-start gap-3">
      <div ref={wrap} {...gridViewportProps(windowed, focusable, onScroll)}>
        <GridTable grid={{ ...view, dataset, windowed, rowCount, columnWidth, marked, rowIndex, viewport: wrap, pick, query: q, headerReview }} />
      </div>
      <ColumnsPanel fields={fields} dataset={dataset} mapping={mapping} onMap={onMap && ((key, header) => {
        clear();
        toColumn(dataset.headers.indexOf(header ?? ''));
        onMap({ [key]: header });
      })} field={field} onField={key => {
        setField(key);
        toColumn(dataset.headers.indexOf(mapping[key] ?? ''));
      }} worksheets={worksheets} copy={copy} notice={notice} competing={headerReview?.competing} />
    </div>
  </section>;
}
function SpacerRow({ height, columns }: { height: number; columns: number }) {
  return height > 0 && <tr aria-hidden="true"><td colSpan={columns} className="p-0" style={{ height }} /></tr>;
}
