import { forwardRef, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Check, ChevronDown, Icon, Loader2, LogOut, MoreHorizontal, Plus, Search, UserPlus, Users, type IconNode, type LucideIcon } from 'lucide-react';
import {
  Button, Chip, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Popover, PopoverContent, PopoverTrigger, SearchInput, Tooltip,
} from '../../../ds/ui.js';
import { dsFocus, dsIcon, dsRadius, dsText } from '../../../ds/theme/tokens.js';
import { DropdownMenuCheckboxItem, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '../../../ds/primitives/dropdown-menu-selection.js';
import { handleSearchMenuKey } from '../../../ds/primitives/overlay-model.js';
import { useDashboardReadOnlyReason } from '../../../state/client-context-model.js';
import { type Field, type Sheet, addTag, searchProps, stamp, syncFailureWhy, tagsOf, MAX_TAG_LENGTH } from './sheets-v2-model.js';
import { holdMenuWidth, leaveWorksheetList, MENU, TOOLBAR_ROW, TOOLBAR_SEARCH, worksheetListFinalFocus } from './sheets-v2-menu.js';
import { matchedCount, type Mapping } from './sheets-v2-dataset-model.js';

const VARIANT = { soft: 'secondary', line: 'outline', plain: 'ghost', primary: 'primary', danger: 'danger' } as const;
export type Look = keyof typeof VARIANT;
export const V2Button = forwardRef<HTMLButtonElement, Omit<ComponentProps<typeof Button>, 'variant'> & { look?: Look }>(function V2Button({ look = 'soft', ...props }, ref) {
  return <Button ref={ref} variant={VARIANT[look]} {...props} />;
});
const V2Icon = forwardRef<HTMLButtonElement, { label: string; children: ReactNode } & Omit<ComponentProps<typeof IconButton>, 'icon' | 'label' | 'children'>>(function V2Icon({ label, children, ...props }, ref) {
  return <IconButton ref={ref} label={label} icon={children} {...props} />;
});
export const Picker = forwardRef<HTMLButtonElement, Omit<ComponentProps<typeof Button>, 'variant' | 'iconAfter'> & { children: ReactNode }>(function Picker({ children, className = '', ...props }, ref) {
  return <Button ref={ref} variant="outline" className={`ds-menu-trigger min-w-0 justify-between ${className}`} iconAfter={<ChevronDown aria-hidden className={`${dsIcon.md} shrink-0 text-ui-muted`} />} {...props}><span className="min-w-0 truncate">{children}</span></Button>;
});

export interface SheetSearch { query: string; onQuery: (query: string) => void }
export function SheetToolbar({ query, onQuery, tracks, children }: SheetSearch & { tracks: string; children?: ReactNode }) {
  return <div className="@container mb-3"><div className={`${TOOLBAR_ROW} ${tracks}`}>
    <div className={`flex items-center ${TOOLBAR_SEARCH}`}>
      <SearchInput aria-label="Search this sheet" placeholder="Search this sheet" {...searchProps(query, onQuery)} className="flex-1" />
    </div>
    {children}
  </div></div>;
}

export const Grey = ({ children, className = '' }: { children: ReactNode; className?: string }) => <span className={`${dsText.body} text-ui-muted ${className}`}>{children}</span>;
const UnmappedFields = ({ labels }: { labels: readonly string[] }) => labels.length > 0 && <>
  <h4 className="ds-menu-label m-0">Not mapped</h4>
  <ul className={`m-0 list-none px-2 pb-1 ${dsText.body} leading-6`}>{labels.map(label => <li key={label}>{label}</li>)}</ul>
</>;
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

const PIN: IconNode = [
  ['path', { key: 'line', d: 'M9.33 14.67 4.38 19.62M14.28 4.06l5.66 5.66' }],
  ['path', { key: 'body', d: 'M15.34 5.12 11.1 9.36l-5.66 1.42 7.78 7.78 1.42-5.66 4.24-4.24Z' }],
];
export const PinButton = ({ sheet, onClick }: { sheet: Sheet; onClick: () => void }) =>
  <IconButton label={`${sheet.pinned ? 'Unpin' : 'Pin'} ${sheet.name}`} aria-pressed={sheet.pinned} onClick={onClick}
    icon={<Icon iconNode={PIN} aria-hidden className={dsIcon.lg} strokeWidth={1.5} fill={sheet.pinned ? 'currentColor' : 'none'} />} className={sheet.pinned ? 'text-[color:var(--ds-fg)]' : ''} />;

export function SyncStatus({ sheet }: { sheet: Sheet }) {
  const sync = sheet.sync;
  if (!sync) return null;
  if (sync.state === 'running') return <span data-sync="running" className="inline-flex min-w-0 max-w-full items-center gap-1 text-ui-info"><Loader2 aria-hidden className={`${dsIcon.sm} shrink-0 animate-spin motion-reduce:animate-none`} /><span className="truncate">Syncing…</span></span>;
  const failed = sync.lastResult === 'failed', never = sync.lastFinishedAt === undefined;
  const text = never ? 'Not synced yet' : failed ? 'Sync failed' : `Synced ${stamp(sync.lastFinishedAt!)}`;
  const status = never ? 'never' : failed ? 'failed' : 'ok';
  const line = <span data-sync={status} tabIndex={failed ? 0 : undefined}
    role={failed ? 'status' : undefined} aria-label={failed ? text : undefined} className={`inline-flex min-w-0 max-w-full items-center gap-1.5 ${failed ? `text-ui-danger ${dsRadius.xs} ${dsFocus}` : ''}`}>
    <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${failed ? 'bg-ui-danger' : never ? 'bg-ui-stroke' : 'bg-ui-positive'}`} /><span className="truncate">{text}</span></span>;
  return failed ? <Tooltip content={`${syncFailureWhy(sheet)} (${stamp(sync.lastFinishedAt!)})`}>{line}</Tooltip> : <Tooltip content={text} whenCut>{line}</Tooltip>;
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

export type MappingNotice = { reason?: string; remedy?: string; readOnly?: boolean; repair?: () => void; keepFields?: boolean };
export interface WorksheetControl { items: readonly { name: string; matched: number }[]; current: string; onSelect: (name: string) => void }
export interface CopyControl { count: number; busy: boolean; onCopy: () => void }
const FIND_ABOVE = 7;

export function WorksheetPicker({ items, current, onSelect, total }: WorksheetControl & { total: number }) {
  const state = useId();
  const [open, setOpen] = useState(false), [query, setQuery] = useState('');
  const trigger = useRef<HTMLButtonElement>(null), search = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null), chosen = useRef(false);
  const partial = items.find(item => item.name === current && item.matched < total);
  const shown = items.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  const find = (value: string) => {
    holdMenuWidth(menu.current);
    setQuery(value);
  };
  const choose = (name: string) => {
    if (name === current || trigger.current === null) return;
    chosen.current = true;
    leaveWorksheetList(trigger.current, () => onSelect(name));
  };
  return <DropdownMenu open={open} onOpenChange={next => {
    setOpen(next);
    if (next) setQuery('');
  }}>
    <DropdownMenuTrigger render={<Picker ref={trigger} aria-label="Worksheet" aria-describedby={state} className="w-full"
      onKeyDown={event => { if (event.repeat && ['Enter', ' '].includes(event.key)) event.preventDefault(); }}>
      {partial && <span aria-hidden className="mr-1.5 inline-block size-1.5 rounded-full align-middle bg-[var(--warning)]" />}{current}</Picker>} />
    <span id={state} hidden>{partial ? `${current}, only ${partial.matched} of ${total} columns matched` : current}</span>
    <DropdownMenuContent ref={menu} align="end" aria-label="Worksheets" className="flex max-w-[min(480px,var(--available-width))] flex-col overflow-hidden"
      finalFocus={() => !chosen.current && worksheetListFinalFocus(trigger.current, menu.current)}
      onKeyDownCapture={event => handleSearchMenuKey(event, search.current, () => setOpen(false))}>
      {items.length > FIND_ABOVE && <div className="mb-1 shrink-0" onKeyDown={event => { if (!['Escape', 'ArrowDown', 'ArrowUp'].includes(event.key)) event.stopPropagation(); }}>
        <SearchInput ref={search} aria-label="Find a worksheet" placeholder="Find a worksheet" {...searchProps(query, find)} /></div>}
      <div tabIndex={-1} className={`-m-1 min-h-0 p-1 ${MENU}`}>
        <DropdownMenuRadioGroup value={current} onValueChange={choose}>
          {shown.map(item => <DropdownMenuRadioItem key={item.name} closeOnClick value={item.name} label={item.name}>
            <span className="min-w-0 flex-1 truncate">{item.name}</span>
            <span className="shrink-0 ds-text-meta tabular-nums text-ui-muted">{item.matched} of {total}</span>
          </DropdownMenuRadioItem>)}
          {shown.length === 0 && <div className={`px-2 py-1.5 ${dsText.body} text-ui-muted`}>No worksheets match.</div>}
        </DropdownMenuRadioGroup>
      </div>
    </DropdownMenuContent>
  </DropdownMenu>;
}

const MappedFields = ({ fields, mapping }: { fields: readonly Field[]; mapping: Mapping }) => <>{fields.map(item => <div key={item.key} className="ds-menu-item">
  <span className="shrink-0">{item.label}</span><Grey className="ml-auto min-w-0 truncate">{mapping[item.key]}</Grey></div>)}</>;

export function ReadOnlyColumns({ fields, existing, mapping, picker, notice }: {
  fields: readonly Field[]; existing: readonly Field[]; mapping: Mapping; picker: ReactNode; notice?: MappingNotice;
}) {
  const readOnlyReason = useDashboardReadOnlyReason();
  const reason = notice?.reason ?? readOnlyReason;
  const matched = matchedCount(fields, mapping);
  const additional = existing.filter(item => mapping[item.key]);
  return <aside aria-label="Columns" className="contents">
    {picker}
    <Popover>
      <h3 className="m-0"><PopoverTrigger asChild><Picker>Columns <span className="tabular-nums text-ui-muted">{matched > 0 || fields.length === 0 ? `${matched} of ${fields.length}` : 'Not mapped'}</span></Picker></PopoverTrigger></h3>
      <PopoverContent title="Columns" hideTitle hideClose align="end" sideOffset={4} width="lg" className={MENU}>
        {reason && <p className="m-0 px-2 py-1.5">{[reason, notice?.remedy].filter(Boolean).join(' ')}</p>}
        <MappedFields fields={fields.filter(item => mapping[item.key])} mapping={mapping} />
        {additional.length > 0 && <>
          <h4 className="ds-menu-label m-0">Other mapped fields</h4>
          <MappedFields fields={additional} mapping={mapping} />
        </>}
        <UnmappedFields labels={fields.filter(item => !mapping[item.key]).map(item => item.label)} />
      </PopoverContent>
    </Popover>
  </aside>;
}
