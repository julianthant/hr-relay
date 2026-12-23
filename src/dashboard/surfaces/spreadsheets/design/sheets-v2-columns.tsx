import { useId, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { dsFocus, dsIcon } from '../../../ds/theme/tokens.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuTrigger } from '../../../ds/primitives/dropdown-menu.js';
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from '../../../ds/primitives/dropdown-menu-selection.js';
import type { Field } from './sheets-v2-model.js';
import { additionalMappedFields } from './sheets-v2-library-model.js';
import { mappingPickerFinalFocus, panelTabIndex, useClearedMappingFocus } from './sheets-v2-focus-model.js';
import { matchedCount, samplesOf, type Dataset, type Mapping } from './sheets-v2-dataset-model.js';
import { leaveWorksheetList, MENU, PANEL_ROW } from './sheets-v2-menu.js';
import {
  Grey, ReadOnlyColumns, SheetToolbar, V2Button, WorksheetList, WorksheetPicker, type CopyControl, type MappingNotice, type SheetSearch, type WorksheetControl,
} from './sheets-v2-ui.js';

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
function keepPanelFocus(button: HTMLButtonElement | null) {
  const heading = button?.closest('aside')?.querySelector<HTMLElement>('h3');
  return () => { if (button !== null && document.activeElement === button) heading?.focus(); };
}
const PanelNotice = ({ reason, repair }: MappingNotice) => reason && <div className="grid gap-1 px-1.5 pb-2">
  <Grey className="ds-text-body">{reason}</Grey>
  {repair && <V2Button ref={keepPanelFocus} look="plain" onClick={repair}>Set up column mapping</V2Button>}
</div>;
const CopyAll = ({ count, busy, onCopy }: CopyControl) => count > 1 && <div className="mt-2 flex border-t border-ui-stroke pt-2">
  <V2Button look="plain" disabled={busy} onClick={onCopy}>Use for all {count} worksheets</V2Button>
</div>;
function ColumnsPanel({ fields, dataset, bindings: { mapping, used }, onMap, field, onField, list, copy, notice, competing }: {
  fields: readonly Field[]; dataset: Dataset; bindings: { mapping: Mapping; used: ReadonlySet<string> }; onMap?: (key: string, header: string | null) => void;
  field?: string; onField: (key: string) => void; list: ReactNode; copy?: CopyControl; notice?: MappingNotice; competing?: ReadonlyMap<number, string> }) {
  const rememberClear = useClearedMappingFocus(mapping);
  const matched = matchedCount(fields, mapping);
  const existing = additionalMappedFields(fields, Object.keys(mapping));
  const showControls = !notice || notice.keepFields, showFieldPickers = onMap && showControls;
  return <aside aria-label="Columns" tabIndex={panelTabIndex(showFieldPickers)} className={`max-h-[min(70vh,640px)] overflow-y-auto sv2-card border border-ui-stroke p-2 ${dsFocus}`}>
    {list || <>
      <div className="flex items-baseline justify-between px-1.5 pb-2 pt-1"><h3 tabIndex={-1} className="m-0 ds-text-ui font-medium">Columns</h3><Grey className="tabular-nums">{matched} of {fields.length}</Grey></div>
      {notice && <PanelNotice {...notice} />}
      {[...fields, ...existing].map((item, index) => showFieldPickers
        ? <FieldRow key={item.key} field={item} dataset={dataset} value={mapping[item.key]} used={used}
        competing={competing} on={field === item.key} onOpen={() => onField(item.key)} onClear={index >= fields.length ? (trigger, popup) => rememberClear(item.key, trigger, popup) : undefined}
        onChange={notice ? undefined : header => onMap(item.key, header)} />
        : <div key={item.key} className={PANEL_ROW}><span>{item.label}</span><Grey>{mapping[item.key] ?? 'Not mapped'}</Grey></div>)}
      {showControls && copy && <CopyAll {...copy} />}
    </>}
  </aside>;
}

const TRACKS = {
  readOnly: ['grid-cols-[minmax(0,1fr)_auto]', 'grid-cols-[minmax(0,1fr)_280px_auto] @max-[640px]:grid-cols-[minmax(0,1fr)_auto]'],
  panel: ['grid-cols-[minmax(0,1fr)]', 'grid-cols-[minmax(0,1fr)_304px] @max-[640px]:grid-cols-[minmax(0,1fr)]'],
} as const;

export function ColumnsLayout({ search, invalid, worksheets, panel, children }: {
  search: SheetSearch; invalid?: string; worksheets?: WorksheetControl; panel: Omit<ComponentProps<typeof ColumnsPanel>, 'list'>; children: ReactNode;
}) {
  const [listing, setListing] = useState(false);
  const { fields, bindings: { mapping }, notice } = panel;
  const total = fields.length, readOnly = notice?.readOnly;
  const several = worksheets && worksheets.items.length > 1 ? worksheets : undefined;
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || !listing) return;
    event.stopPropagation();
    leaveWorksheetList(event.currentTarget, () => setListing(false));
  };
  const picker = several && <div onKeyDown={onKeyDown}><WorksheetPicker {...several} total={total} open={listing} onOpen={setListing} /></div>;
  const list = several && listing && <WorksheetList {...several} total={total} onClose={() => setListing(false)} className={readOnly ? MENU : ''} />;
  return <>
    <SheetToolbar {...search} tracks={TRACKS[readOnly ? 'readOnly' : 'panel'][several ? 1 : 0]}>
      {readOnly ? <ReadOnlyColumns fields={fields} existing={additionalMappedFields(fields, Object.keys(mapping))} mapping={mapping} picker={picker} list={list} onKeyDown={onKeyDown} /> : picker}
    </SheetToolbar>
    {invalid && <p role="status" className="mb-2 ds-text-body text-[color:var(--warning)]">{invalid}</p>}
    <div className={readOnly ? undefined : 'grid grid-cols-[minmax(0,1fr)_304px] items-start gap-3'} onKeyDown={readOnly ? undefined : onKeyDown}>
      {children}{!readOnly && <ColumnsPanel {...panel} list={list} />}
    </div>
  </>;
}
