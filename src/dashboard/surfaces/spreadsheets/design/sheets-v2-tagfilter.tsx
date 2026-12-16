import { useState, type ReactNode } from 'react';
import { Tag as TagIcon } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../../../ds/primitives/dropdown-menu.js';
import { DropdownMenuCheckboxItem, DropdownMenuSeparator } from '../../../ds/primitives/dropdown-menu-selection.js';
import { SearchInput } from '../../../ds/ui.js';
import { dsIcon, dsText } from '../../../ds/theme/tokens.js';
import { Picker, WorkflowIcon } from './sheets-v2-ui.js';
import { searchProps } from './sheets-v2-model.js';
import { MENU } from './sheets-v2-menu.js';

export function TagFilter({ groups, value, onChange }: { groups: { workflows: readonly string[]; tags: readonly string[] }; value: readonly string[]; onChange: (tags: readonly string[]) => void }) {
  const [query, setQuery] = useState('');
  const match = (tag: string) => tag.toLowerCase().includes(query.trim().toLowerCase());
  const workflows = groups.workflows.filter(match), tags = groups.tags.filter(match);
  const option = (tag: string, icon?: ReactNode) => <DropdownMenuCheckboxItem key={tag} checked={value.includes(tag)} onSelect={event => event.preventDefault()}
    onCheckedChange={checked => onChange(checked ? [...value, tag] : value.filter(item => item !== tag))}>{icon}{tag}</DropdownMenuCheckboxItem>;
  return <DropdownMenu onOpenChange={open => { if (!open) setQuery(''); }}>
    <DropdownMenuTrigger render={<Picker aria-label="Filter by tag" icon={<TagIcon aria-hidden className={`${dsIcon.md} text-ui-muted`} />}>{value.length ? value.join(', ') : 'All tags'}</Picker>} />
    <DropdownMenuContent align="start" className="flex w-[240px] flex-col overflow-hidden">
      <div className="mb-1 shrink-0" onKeyDown={event => { if (!['Escape', 'ArrowDown', 'ArrowUp'].includes(event.key)) event.stopPropagation(); }}><SearchInput aria-label="Find a tag" placeholder="Find a tag" {...searchProps(query, setQuery)} /></div>
      <div className={`min-h-0 ${MENU}`}>
        <DropdownMenuCheckboxItem checked={!value.length} onCheckedChange={() => onChange([])} onSelect={event => event.preventDefault()}>All tags</DropdownMenuCheckboxItem>
        {workflows.map(tag => option(tag, <WorkflowIcon name={tag} />))}
        {workflows.length > 0 && tags.length > 0 && <DropdownMenuSeparator />}
        {tags.map(tag => option(tag))}
        {!workflows.length && !tags.length && <div className={`px-2 py-1.5 ${dsText.body} text-ui-muted`}>No tags match.</div>}
      </div>
    </DropdownMenuContent>
  </DropdownMenu>;
}
