import type { KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { columnName } from '../spreadsheet-editor-model.js';
import { PREVIEW_ROW_HEIGHT, type useCellSelection, type useGridScroll } from './sheets-v2-dataset-model.js';

type Selection = ReturnType<typeof useCellSelection>;
type Size = { rowCount: number; columnCount: number; columnWidth: number };

export function selectedRange(box: Selection['box'], rowIndex: (index: number) => number) {
  if (!box) return '';
  const start = columnName(box.c0) + String(rowIndex(box.r0) + 1);
  const end = columnName(box.c1) + String(rowIndex(box.r1) + 1);
  return start === end ? `${start} selected` : `${start} to ${end} selected`;
}

function destination(range: Selection['range'], key: string, size: Size) {
  const r = range ? range.r1 + Number(key === 'ArrowDown') - Number(key === 'ArrowUp') : 0;
  const c = range ? range.c1 + Number(key === 'ArrowRight') - Number(key === 'ArrowLeft') : 0;
  return r < 0 || c < 0 || r >= size.rowCount || c >= size.columnCount ? undefined : { r, c };
}

export function moveCell(event: KeyboardEvent<HTMLDivElement>, { range, clear, pick }: Selection, size: Size, scroll: ReturnType<typeof useGridScroll>['onScroll']) {
  const { currentTarget: grid, key } = event;
  if (key === 'Escape' && range) {
    event.preventDefault();
    event.stopPropagation();
    clear();
    grid.focus({ preventScroll: true });
    return;
  }
  if (!key.startsWith('Arrow') || event.metaKey || event.ctrlKey || event.altKey) return;
  event.preventDefault();
  const next = destination(range, key, size);
  if (!next) return;
  const { r, c } = next;
  const target = () => grid.querySelector<HTMLElement>(`[data-cell="${r}:${c}"]`);
  if (!target()) {
    grid.scrollTop = Math.max(0, (r - 1) * PREVIEW_ROW_HEIGHT);
    grid.scrollLeft = Math.max(0, (c - 1) * size.columnWidth);
    flushSync(() => scroll(event));
  }
  const cell = target();
  if (!cell) throw new Error('Worksheet cell unavailable');
  pick.down(r, c, event.shiftKey, false);
  cell.focus({ preventScroll: true });
  grid.tabIndex = -1;
  cell.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}
