import { useMemo, useState } from 'react';
import { operatorTags, searchProps, tableOf, tagsOf, workflowTags, type Sheet } from './sheets-v2-model.js';

const newestFirst = (sheets: readonly Sheet[]): readonly Sheet[] => sheets.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
const CREATED_ROWS = 8;
export interface SheetFold { readonly limit: number; readonly expanded: boolean; readonly onToggle: () => void }

export function useSheetFilter(sheets: readonly Sheet[], openId: string | null, catalogSettled: boolean) {
  const [filter, setFilter] = useState<readonly string[]>([]);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [lastOpenId, setLastOpenId] = useState(openId);
  const activeFilter = useMemo(() => filter.filter(tag => sheets.some(sheet => tagsOf(sheet).includes(tag))), [filter, sheets]);
  if (catalogSettled && activeFilter.length !== filter.length) setFilter(activeFilter);
  const visible = useMemo(() => newestFirst(sheets).filter(sheet => (!activeFilter.length || activeFilter.some(tag => tagsOf(sheet).includes(tag)))
    && sheet.name.toLowerCase().includes(query.trim().toLowerCase())), [sheets, activeFilter, query]);
  const pinned = visible.filter(sheet => tableOf(sheet) === 'Pinned');
  const created = visible.filter(sheet => tableOf(sheet) === 'Spreadsheets');
  if (lastOpenId !== openId) {
    setLastOpenId(openId);
    if (created.findIndex(sheet => sheet.id === lastOpenId) >= CREATED_ROWS) setExpanded(true);
  }
  const fold: SheetFold = { limit: CREATED_ROWS, expanded, onToggle: () => setExpanded(current => !current) };
  const tables = [
    { title: 'Pinned', items: pinned, fold: undefined },
    { title: 'Spreadsheets', items: created, fold },
  ].filter(table => table.items.length);
  return { tables,
    search: searchProps(query, setQuery),
    tagFilter: { value: activeFilter, onChange: setFilter, groups: { workflows: workflowTags(sheets), tags: operatorTags(sheets) } } };
}
