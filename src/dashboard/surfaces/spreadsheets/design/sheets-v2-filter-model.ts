import { useMemo, useState } from 'react';
import { newestFirst, operatorTags, searchProps, tableOf, tagsOf, workflowTags, type Sheet } from './sheets-v2-model.js';

const CREATED_ROWS = 8;
export interface SheetFold { readonly limit: number; readonly expanded: boolean; readonly onToggle: () => void }

export function useSheetFilter(sheets: readonly Sheet[], openId: string | null, catalogSettled: boolean) {
  const [filter, setFilter] = useState<readonly string[]>([]);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [lastOpenId, setLastOpenId] = useState(openId);
  const activeFilter = useMemo(() => filter.filter(tag => sheets.some(sheet => tagsOf(sheet).includes(tag))), [filter, sheets]);
  if (catalogSettled && activeFilter.length !== filter.length) setFilter(activeFilter);
  const sorted = useMemo(() => newestFirst(sheets), [sheets]);
  const groups = useMemo(() => ({ workflows: workflowTags(sheets), tags: operatorTags(sheets) }), [sheets]);
  const term = query.trim().toLowerCase();
  const { Pinned: pinned = [], Spreadsheets: created = [] } = useMemo(() => Object.groupBy(sorted.filter(sheet =>
    sheet.name.toLowerCase().includes(term) && (!activeFilter.length || activeFilter.some(tag => tagsOf(sheet).includes(tag)))), tableOf), [sorted, activeFilter, term]);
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
    tagFilter: { value: activeFilter, onChange: setFilter, groups } };
}
