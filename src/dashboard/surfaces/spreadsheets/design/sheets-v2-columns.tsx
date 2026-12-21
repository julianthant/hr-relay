import { useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { SearchInput } from '../../../ds/ui.js';
import { dsFocus, dsIcon } from '../../../ds/theme/tokens.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuTrigger } from '../../../ds/primitives/dropdown-menu.js';
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from '../../../ds/primitives/dropdown-menu-selection.js';
import { searchProps, type Field } from './sheets-v2-model.js';
import { matchedCount, samplesOf, type Dataset, type Mapping } from './sheets-v2-dataset-model.js';
import { Grey, Picker, V2Button } from './sheets-v2-ui.js';
import { MENU } from './sheets-v2-menu.js';

export type MappingNotice = { reason: string; repair?: () => void; keepFields?: boolean };

const PANEL_ROW = `flex min-h-8 w-full items-center justify-between rounded-md pl-2 pr-1 text-left ds-text-ui ${dsFocus}`;
function FieldRow({ field, dataset, value, used, on, onOpen, onChange, competing }: { field: Field; dataset: Dataset; value: string | null; used: ReadonlySet<string>; on: boolean; onOpen: () => void; onChange?: (header: string | null) => void; competing?: ReadonlyMap<number, string> }) {
  const [open, setOpen] = useState(false);
  if (open && !onChange) setOpen(false);
  return <DropdownMenu open={open} onOpenChange={next => {
    if (next && !onChange) return;
    setOpen(next);
    if (next) onOpen();
  }}><DropdownMenuTrigger aria-disabled={!onChange || undefined} render={<button type="button" aria-label={`${field.label} column, ${value ?? 'not mapped'}`} data-on={on || undefined} data-mapping-field
    className={`${PANEL_ROW} gap-2 ${on ? 'bg-[var(--ds-accent-quiet)]' : 'hover:bg-ui-hover'}`}>
    <span className="min-w-0 truncate">{field.label}</span>
    <span className={`inline-flex min-w-0 items-center gap-1 ds-text-body ${value ? 'text-[color:var(--ds-fg-secondary)]' : 'text-ui-muted'}`}><span className="truncate">{value ?? 'Choose'}</span><ChevronDown aria-hidden className={`${dsIcon.sm} shrink-0`} /></span>
  </button>} />
    <DropdownMenuContent align="end" className={`min-w-[340px] ${MENU}`}><DropdownMenuGroup><DropdownMenuLabel>{field.label} column</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={value ?? ''} onValueChange={next => onChange?.(next === '' ? null : next)}>
        {open && dataset.headers.map((header, column) => (header === value || !used.has(header)) && <DropdownMenuRadioItem closeOnClick key={header} value={header}><span className="flex min-w-0 flex-1 items-baseline gap-3">
          <span className="whitespace-nowrap">{header}</span>
          {competing?.has(column) && <span className="shrink-0 text-[color:var(--warning)]">{competing.get(column)}</span>}
          <Grey className="ml-auto truncate">{samplesOf(dataset, column)}</Grey>
        </span></DropdownMenuRadioItem>)}
        <DropdownMenuRadioItem closeOnClick value="">None</DropdownMenuRadioItem>
      </DropdownMenuRadioGroup></DropdownMenuGroup>
    </DropdownMenuContent></DropdownMenu>;
}
export interface WorksheetControl { items: readonly { name: string; matched: number }[]; current: string; onSelect: (name: string) => void }
export interface CopyControl { count: number; busy: boolean; onCopy: () => void }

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

export function ColumnsPanel({ fields, dataset, mapping, onMap, field, onField, worksheets, copy, notice, competing }: { fields: readonly Field[]; dataset: Dataset; mapping: Mapping; onMap?: (key: string, header: string | null) => void;
  field?: string; onField: (key: string) => void; worksheets?: WorksheetControl; copy?: CopyControl; notice?: MappingNotice; competing?: ReadonlyMap<number, string> }) {
  const [listing, setListing] = useState(false);
  const [query, setQuery] = useState('');
  const matched = matchedCount(fields, mapping), partial = (count: number) => count < fields.length;
  const current = worksheets?.items.find(item => item.name === worksheets.current);
  const close = () => { setListing(false); setQuery(''); };
  const used = new Set(Object.values(mapping).filter((header): header is string => !!header));
  const showControls = !notice || notice.keepFields;
  const showFieldPickers = onMap && showControls;
  return <aside aria-label="Columns" className="sv2-card border border-ui-stroke p-2" onKeyDown={event => { if (event.key === 'Escape' && listing) { event.stopPropagation(); close(); } }}>
    {worksheets && worksheets.items.length > 1 && <div className="pb-2"><Picker aria-label="Worksheet" aria-expanded={listing} className="w-full" onClick={() => listing ? close() : setListing(true)}>
      {current && partial(current.matched) && <span aria-hidden className="mr-1.5 inline-block size-1.5 rounded-full align-middle bg-[var(--warning)]" />}{worksheets.current}</Picker></div>}
    {listing && worksheets ? <>
      <SearchInput aria-label="Find a worksheet" placeholder="Find a worksheet" {...searchProps(query, setQuery)} />
      <ul aria-label="Worksheets" className="mt-1">{worksheets.items.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase())).map(item =>
        <WorksheetItem key={item.name} item={item} current={worksheets.current} total={fields.length} onPick={() => { worksheets.onSelect(item.name); close(); }} />)}</ul>
    </> : <>
      <div className="flex items-baseline justify-between px-1.5 pb-2 pt-1"><h3 tabIndex={-1} className="m-0 ds-text-ui font-medium">Columns</h3><Grey className="tabular-nums">{matched} of {fields.length}</Grey></div>
      {notice && <div className="grid gap-1 px-1.5 pb-2">
        <Grey className="ds-text-body">{notice.reason}</Grey>
        {notice.repair && <V2Button ref={keepPanelFocus} look="plain" onClick={notice.repair}>Set up column mapping</V2Button>}
      </div>}
      {fields.map(item => showFieldPickers ? <FieldRow key={item.key} field={item} dataset={dataset} value={mapping[item.key]} used={used} competing={competing} on={field === item.key} onOpen={() => onField(item.key)}
        onChange={notice ? undefined : header => onMap(item.key, header)} />
        : <div key={item.key} className={PANEL_ROW}><span>{item.label}</span><Grey>{mapping[item.key] ?? 'Not mapped'}</Grey></div>)}
      {showControls && copy && copy.count > 1 && <div className="mt-2 flex border-t border-ui-stroke pt-2"><V2Button look="plain" disabled={copy.busy} onClick={copy.onCopy}>Use for all {copy.count} worksheets</V2Button></div>}
    </>}
  </aside>;
}
