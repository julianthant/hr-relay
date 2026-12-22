import { forwardRef, useId, useLayoutEffect, useRef, useState, type ComponentProps, type MouseEvent, type ReactNode } from 'react';
import { ArrowLeft, Check, ChevronDown, ChevronRight, Loader2, LogOut, MoreHorizontal, Pin, Plus, Search, UserPlus, Users, type LucideIcon } from 'lucide-react';
import { Button, Chip, IconButton, SearchInput, Tooltip, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../../ds/ui.js';
import { dsFocus, dsIcon, dsRadius, dsText } from '../../../ds/theme/tokens.js';
import { DropdownMenuCheckboxItem } from '../../../ds/primitives/dropdown-menu-selection.js';
import { askAssistant } from '../../shell/assistant-launcher-model.js';
import { type Field, type Sheet, addTag, searchProps, stamp, syncFailureWhy, tagsOf, MAX_TAG_LENGTH } from './sheets-v2-model.js';
import { MENU, PANEL_ROW } from './sheets-v2-menu.js';
import { matchedCount, type Mapping } from './sheets-v2-dataset-model.js';

const VARIANT = { soft: 'secondary', line: 'outline', plain: 'ghost', primary: 'primary', danger: 'danger' } as const;
export type Look = keyof typeof VARIANT;
export const V2Button = forwardRef<HTMLButtonElement, Omit<ComponentProps<typeof Button>, 'variant'> & { look?: Look }>(function V2Button({ look = 'soft', ...props }, ref) {
  return <Button ref={ref} variant={VARIANT[look]} {...props} />;
});
export const LibraryLink = ({ onClick, disabled }: { onClick: (event: MouseEvent<HTMLButtonElement>) => void; disabled?: boolean }) => <nav aria-label="Breadcrumb" className="mb-2">
  <V2Button look="plain" size="sm" className="-ml-2" disabled={disabled} icon={<ArrowLeft aria-hidden className={dsIcon.sm} />} onClick={onClick}
    onKeyDown={event => { if (event.key === 'Enter' && event.repeat) event.preventDefault(); }}>Spreadsheets</V2Button>
</nav>;
const V2Icon = forwardRef<HTMLButtonElement, { label: string; children: ReactNode } & Omit<ComponentProps<typeof IconButton>, 'icon' | 'label' | 'children'>>(function V2Icon({ label, children, ...props }, ref) {
  return <IconButton ref={ref} label={label} icon={children} {...props} />;
});
export const Picker = forwardRef<HTMLButtonElement, Omit<ComponentProps<typeof Button>, 'variant' | 'iconAfter'> & { children: ReactNode }>(function Picker({ children, className = '', ...props }, ref) {
  return <Button ref={ref} variant="outline" className={`ds-menu-trigger min-w-0 justify-between ${className}`} iconAfter={<ChevronDown aria-hidden className={`${dsIcon.md} shrink-0 text-ui-muted`} />} {...props}><span className="min-w-0 truncate">{children}</span></Button>;
});

export function SheetToolbar({ query, onQuery, onCopy, saved }: { query: string; onQuery: (query: string) => void; onCopy?: () => void; saved: boolean }) {
  return <div className="ds-toolbar-row mb-3 flex items-center gap-2">
    <SearchInput aria-label="Search this sheet" placeholder="Search this sheet" {...searchProps(query, onQuery)} className="w-[280px]" />
    {onCopy && <V2Button onClick={onCopy}>Copy</V2Button>}
    {saved && <V2Button className="ml-auto" data-assistant-launcher="" onClick={askAssistant}>Ask Relay</V2Button>}
  </div>;
}

export const Grey = ({ children, className = '' }: { children: ReactNode; className?: string }) => <span className={`${dsText.body} text-ui-muted ${className}`}>{children}</span>;
export const UnmappedFields = ({ labels }: { labels: readonly string[] }) => labels.length > 0 && <Grey className="block px-2 py-1">Not mapped: {labels.join(', ')}</Grey>;
const WORKFLOW_ICONS: Readonly<Record<string, LucideIcon>> = { 'Person Lookup': Search, Separations: LogOut, Onboarding: UserPlus, 'Emergency Contact': Users };
export const WorkflowIcon = ({ name }: { name: string }) => { const Icon = WORKFLOW_ICONS[name]; return Icon ? <Icon aria-hidden className={`${dsIcon.md} shrink-0`} /> : null; };
export const Tag = ({ children, onRemove, workflow }: { children: string; onRemove?: () => void; workflow?: boolean }) => {
  const Icon = workflow ? WORKFLOW_ICONS[children] : undefined;
  return <Chip className="sv2-tag" icon={Icon && <Icon aria-hidden className={dsIcon.sm} />} onRemove={onRemove} removeLabel="Remove tag">{children}</Chip>;
};
export const SheetChips = ({ sheet }: { sheet: Sheet }) => <>{tagsOf(sheet).map(tag => <Tag key={tag} workflow={tag === sheet.workflow}>{tag}</Tag>)}</>;

const GAP = 4;
export function TagsFit({ sheet, after }: { sheet: Sheet; after?: ReactNode }) {
  const tags = tagsOf(sheet), key = tags.join('\u0000');
  const box = useRef<HTMLDivElement>(null), probe = useRef<HTMLDivElement>(null), tail = useRef<HTMLSpanElement>(null);
  const [count, setCount] = useState(tags.length);
  useLayoutEffect(() => {
    const element = box.current, ruler = probe.current; if (!element || !ruler) return;
    const fit = () => {
      const sizes = [...ruler.children].map(child => (child as HTMLElement).offsetWidth), plus = sizes.pop() ?? 0, room = element.clientWidth - (tail.current ? tail.current.offsetWidth + GAP : 0);
      let next = tags.length;
      while (next > 0 && sizes.slice(0, next).reduce((sum, size) => sum + size + GAP, -GAP) + (next < tags.length ? GAP + plus : 0) > room) next -= 1;
      setCount(next);
    };
    fit(); const observer = new ResizeObserver(fit); observer.observe(element); return () => observer.disconnect();
  }, [key, tags.length]);
  const hidden = tags.length - count;
  return <div ref={box} className="relative flex min-h-6 min-w-0 flex-1 items-center gap-1 overflow-hidden">
    <div ref={probe} aria-hidden className="pointer-events-none invisible absolute left-0 top-0 flex gap-1 whitespace-nowrap"><SheetChips sheet={sheet} /><Tag>{`+${tags.length}`}</Tag></div>
    {tags.slice(0, count).map(tag => <Tag key={tag} workflow={tag === sheet.workflow}>{tag}</Tag>)}
    {hidden > 0 && <Tooltip content={<span className="grid gap-0.5">{tags.map(tag => <span key={tag}>{tag}</span>)}</span>}><span tabIndex={0} role="img" aria-label={`${hidden} more tags: ${tags.join(', ')}`} className={`shrink-0 rounded-[var(--ds-radius-sm)] ${dsFocus}`}><Chip>{`+${hidden}`}</Chip></span></Tooltip>}
    {after && <span ref={tail} className="flex shrink-0">{after}</span>}
  </div>;
}

export function TagMenu({ name, tags, bank, onChange, text: buttonText }: {
  text?: string; name: string; tags: readonly string[]; bank: readonly string[]; onChange: (tags: readonly string[]) => void;
}) {
  const [query, setQuery] = useState('');
  const text = query.trim(), all = [...new Set([...bank, ...tags])].toSorted((a, b) => a.localeCompare(b));
  const shown = all.filter(tag => tag.toLowerCase().includes(text.toLowerCase()));
  const creatable = !all.some(tag => tag.toLowerCase() === text.toLowerCase()) && addTag(tags, text) !== undefined;
  const create = () => { const next = addTag(tags, text); if (next) { onChange(next); setQuery(''); } };
  const toggle = (tag: string) => (checked: boolean) => { const next = checked ? addTag(tags, tag) : tags.filter(item => item !== tag); if (next) onChange(next); };
  return <DropdownMenu onOpenChange={open => { if (!open) setQuery(''); }}>
    <DropdownMenuTrigger render={buttonText ? <V2Button size="sm" className="-ml-2" look="plain" aria-label={`Add a tag to ${name}`} icon={<Plus aria-hidden className={dsIcon.sm} />}>{buttonText}</V2Button>
      : <IconButton variant="outline" size="xs" label={`Add a tag to ${name}`} icon={<Plus aria-hidden className={dsIcon.sm} />} onClick={event => event.stopPropagation()} />} />
    <DropdownMenuContent align="start" className="flex w-[232px] flex-col overflow-hidden" onClick={event => event.stopPropagation()}>
      <div className="mb-1 shrink-0" onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); create(); } if (!['Escape', 'ArrowDown', 'ArrowUp'].includes(event.key)) event.stopPropagation(); }}>
        <SearchInput aria-label="Find or create a tag" placeholder="Find or create a tag" maxLength={MAX_TAG_LENGTH} value={query} onChange={event => setQuery(event.target.value)} onClear={() => setQuery('')} /></div>
      <div className={`min-h-0 ${MENU}`}>
        {shown.map(tag => {
          const on = tags.includes(tag);
          return <DropdownMenuCheckboxItem key={tag} className="sv2-tag-item" checked={on} onCheckedChange={toggle(tag)} onSelect={event => event.preventDefault()}>
            <span aria-hidden className={`ds-checkbox-control inline-flex size-4 shrink-0 items-center justify-center border ${dsRadius.xs} ${on ? 'border-transparent bg-[var(--ds-accent)]' : 'border-[color:var(--ds-control-border)] bg-[var(--ds-surface-2)]'}`}>
              {on && <Check className="size-3 text-[color:var(--ds-accent-fg)]" />}</span>{tag}</DropdownMenuCheckboxItem>;
        })}
        {creatable && <DropdownMenuItem closeOnClick={false} onSelect={create}>Create “{text}”</DropdownMenuItem>}
        {!shown.length && !creatable && <div className={`px-2 py-1.5 ${dsText.body} text-ui-muted`}>No tags match.</div>}
      </div>
    </DropdownMenuContent>
  </DropdownMenu>;
}

export const PinButton = ({ sheet, onClick }: { sheet: Sheet; onClick: () => void }) =>
  <IconButton label={`${sheet.pinned ? 'Unpin' : 'Pin'} ${sheet.name}`} aria-pressed={sheet.pinned} onClick={onClick}
    icon={<Pin aria-hidden className={dsIcon.lg} fill={sheet.pinned ? 'currentColor' : 'none'} />} className={sheet.pinned ? 'text-[color:var(--ds-fg)]' : ''} />;

export function SyncStatus({ sheet }: { sheet: Sheet }) {
  const sync = sheet.sync;
  if (!sync) return null;
  if (sync.state === 'running') return <span data-sync="running" className="inline-flex min-w-0 max-w-full items-center gap-1 text-ui-info"><Loader2 aria-hidden className={`${dsIcon.sm} shrink-0 animate-spin motion-reduce:animate-none`} /><span className="truncate">Syncing…</span></span>;
  const failed = sync.lastResult === 'failed', never = sync.lastFinishedAt === undefined;
  const text = never ? 'Not synced yet' : failed ? 'Sync failed' : `Synced ${stamp(sync.lastFinishedAt!)}`;
  const status = never ? 'never' : failed ? 'failed' : 'ok';
  const line = <span data-sync={status} title={status === 'ok' ? text : undefined} tabIndex={failed ? 0 : undefined}
    role={failed ? 'status' : undefined} aria-label={failed ? text : undefined} className={`inline-flex min-w-0 max-w-full items-center gap-1.5 ${failed ? `text-ui-danger ${dsRadius.xs} ${dsFocus}` : ''}`}>
    <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${failed ? 'bg-ui-danger' : never ? 'bg-ui-stroke' : 'bg-ui-positive'}`} /><span className="truncate">{text}</span></span>;
  return failed ? <Tooltip content={`${syncFailureWhy(sheet)} (${stamp(sync.lastFinishedAt!)})`}>{line}</Tooltip> : line;
}

export type MenuAction = 'pin' | 'sync' | 'link' | 'clone' | 'rename' | 'delete';
export function SheetMenu({ sheet, onAction, label }: { sheet: Sheet; onAction: (action: MenuAction) => void; label: string }) {
  const item = (action: MenuAction, text: string) => <DropdownMenuItem onSelect={() => onAction(action)}>{text}</DropdownMenuItem>;
  return <DropdownMenu><DropdownMenuTrigger render={<V2Icon label={`Actions for ${label}`}><MoreHorizontal aria-hidden className={dsIcon.lg} /></V2Icon>} /><DropdownMenuContent align="end" className={`min-w-[210px] ${MENU}`}>
    {item('pin', sheet.pinned ? 'Unpin' : 'Pin')}
    {sheet.sharePoint && (sheet.sync?.state === 'running' ? <DropdownMenuItem disabled>Syncing…</DropdownMenuItem> : item('sync', sheet.sync?.lastResult === 'failed' ? 'Retry sync' : 'Sync now'))}
    {item('link', sheet.sharePoint ? 'Change SharePoint link…' : 'Link to SharePoint…')}
    {item('clone', 'Clone')}
    {item('rename', 'Rename')}
    <DropdownMenuSeparator />
    <DropdownMenuItem variant="destructive" onSelect={() => onAction('delete')}>Delete</DropdownMenuItem>
  </DropdownMenuContent></DropdownMenu>;
}

export type MappingNotice = { reason: string; readOnly?: boolean; repair?: () => void; keepFields?: boolean };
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
export const PanelNotice = ({ reason, repair }: MappingNotice) => reason && <div className="grid gap-1 px-1.5 pb-2">
  <Grey className="ds-text-body">{reason}</Grey>
  {repair && <V2Button ref={keepPanelFocus} look="plain" onClick={repair}>Set up column mapping</V2Button>}
</div>;
export const CopyAll = ({ count, busy, onCopy }: CopyControl) => count > 1 && <div className="mt-2 flex border-t border-ui-stroke pt-2">
  <V2Button look="plain" disabled={busy} onClick={onCopy}>Use for all {count} worksheets</V2Button>
</div>;

export function WorksheetPicker({ items, current, total, open, onOpen }: Pick<WorksheetControl, 'items' | 'current'> & { total: number; open: boolean; onOpen: (open: boolean) => void }) {
  const partial = items.some(item => item.name === current && item.matched < total);
  return <Picker aria-label="Worksheet" aria-expanded={open} className="w-full" onClick={() => onOpen(!open)}>
    {partial && <span aria-hidden className="mr-1.5 inline-block size-1.5 rounded-full align-middle bg-[var(--warning)]" />}{current}</Picker>;
}

export function WorksheetList({ items, current, onSelect, total, onClose }: WorksheetControl & { total: number; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const shown = items.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <div>
    <SearchInput aria-label="Find a worksheet" placeholder="Find a worksheet" {...searchProps(query, setQuery)} />
    <ul aria-label="Worksheets" className="mt-1">{shown.map(item => <WorksheetItem key={item.name} item={item} current={current} total={total} onPick={() => {
      onSelect(item.name);
      onClose();
    }} />)}</ul>
  </div>;
}

export function ReadOnlyColumns({ fields, existing, mapping, reason, worksheets }: {
  fields: readonly Field[]; existing: readonly Field[]; mapping: Mapping; reason: string; worksheets?: WorksheetControl;
}) {
  const [open, setOpen] = useState(false), [listing, setListing] = useState(false), names = useId();
  const total = fields.length;
  return <aside aria-label="Columns" className="mb-3 grid gap-2" onKeyDown={event => {
    if (event.key !== 'Escape' || !listing) return;
    event.stopPropagation();
    setListing(false);
  }}>
    <div className="flex flex-wrap items-center gap-2">
      {worksheets && worksheets.items.length > 1 && <div className="w-[280px]"><WorksheetPicker {...worksheets} total={total} open={listing} onOpen={setListing} /></div>}
      <h3 className="m-0"><V2Button look="plain" size="sm" className={worksheets && worksheets.items.length > 1 ? '' : '-ml-2'} aria-expanded={open} aria-controls={open ? names : undefined}
        icon={<ChevronRight aria-hidden className={`${dsIcon.sm} transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} />}
        onClick={() => setOpen(!open)}>Columns <Grey className="tabular-nums">{matchedCount(fields, mapping)} of {total}</Grey></V2Button></h3>
      {reason && <Grey>{reason}</Grey>}
    </div>
    {listing && worksheets && <div className="max-w-[304px]"><WorksheetList {...worksheets} total={total} onClose={() => setListing(false)} /></div>}
    {open && <div id={names} className="sv2-card border border-ui-stroke p-2">
      <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-x-4">{[...fields, ...existing].filter(item => mapping[item.key]).map(item =>
        <div key={item.key} className={`${PANEL_ROW} gap-3`}><span>{item.label}</span><Grey className="truncate">{mapping[item.key]}</Grey></div>)}</div>
      <UnmappedFields labels={fields.filter(item => !mapping[item.key]).map(item => item.label)} />
    </div>}
  </aside>;
}
