import { useState, type FocusEvent } from 'react';
import { useViewState } from '../../../app/navigation/view-route-model.js';
import { useSpreadsheetWiringAdapter } from '../../../state/spreadsheet-wiring-adapter.js';
import { useSheetAccess } from './sheets-v2-access-model.js';

const ROW = 'li[data-sheet]';
const SEARCH = 'input[aria-label="Search spreadsheets"]';

function scrolledAncestors(element: HTMLElement) {
  const scrolled: { readonly scroller: HTMLElement; readonly top: number }[] = [];
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    scrolled.push({ scroller: parent, top: parent.scrollTop });
  }
  return scrolled;
}

type VisitedRow = { readonly id: string | undefined; readonly index: number };
type SheetFocusState = {
  section: HTMLElement | null;
  detail: HTMLElement | null;
  last: Element | null;
  automaticBack: boolean;
  visited: VisitedRow | undefined;
  scrolled: { readonly scroller: HTMLElement; readonly top: number }[];
};

function visitedRow(shown: readonly HTMLElement[], visited?: VisitedRow): HTMLElement | undefined {
  if (visited === undefined) return undefined;
  const { id, index } = visited;
  return shown.find(row => row.dataset.sheet === id) ?? shown[Math.max(0, Math.min(index, shown.length - 1))];
}

function backButton(detail: HTMLElement | null) {
  return detail?.querySelector<HTMLElement>('button') ?? undefined;
}

function retryButton(detail: HTMLElement | null) {
  return detail?.querySelector<HTMLElement>('[role="alert"] button') ?? undefined;
}

function focusNeedsRecovery(state: SheetFocusState): boolean {
  const { section, detail, last } = state;
  const active = document.activeElement;
  if (active !== null && active !== document.body) {
    if (active === section || active === detail) return true;
    if (detail === null || !detail.contains(active)) return false;
    return active === backButton(detail) || active === retryButton(detail);
  }
  return last !== null && !last.isConnected;
}

function place(state: SheetFocusState, target: HTMLElement, options?: FocusOptions) {
  state.last = target;
  target.focus(options);
}

function rowsOf(state: SheetFocusState): readonly HTMLElement[] {
  return state.section === null ? [] : [...state.section.querySelectorAll<HTMLElement>(ROW)];
}

function recoverList(state: SheetFocusState) {
  if (state.section === null || !focusNeedsRecovery(state)) return;
  const row = visitedRow(rowsOf(state), state.visited);
  const search = state.section.querySelector<HTMLElement>(SEARCH);
  place(state, row ?? search ?? state.section, { preventScroll: row?.dataset.sheet === state.visited?.id && row !== undefined });
}

function restoreScroll(state: SheetFocusState) {
  for (const { scroller, top } of state.scrolled) scroller.scrollTop = top;
  state.scrolled = [];
}

function enterDetail(state: SheetFocusState, element: HTMLElement) {
  const entering = state.detail !== element;
  state.detail = element;
  const id = element.dataset.sheet;
  if (state.visited?.id !== id) state.visited = { id, index: -1 };
  if (entering) {
    for (const { scroller } of state.scrolled) scroller.scrollTop = 0;
  }
  const back = backButton(element);
  const lost = document.activeElement === null || document.activeElement === document.body;
  const active = document.activeElement;
  if (back && ((lost && (entering || focusNeedsRecovery(state))) || active === state.section || active === element)) {
    place(state, back, { preventScroll: true });
    state.automaticBack = true;
  }
}

function holdDetail(state: SheetFocusState) {
  const back = backButton(state.detail);
  if (back && state.detail?.contains(document.activeElement)) {
    place(state, back, { preventScroll: true });
    state.automaticBack = true;
  }
}

function focusFailure(state: SheetFocusState, element: HTMLElement | null) {
  const action = element?.querySelector<HTMLElement>('button');
  if (!action || !focusNeedsRecovery(state)) return;
  if (document.activeElement === backButton(state.detail) && !state.automaticBack) return;
  place(state, action);
}

function createSheetFocus() {
  const state: SheetFocusState = { section: null, detail: null, last: null, automaticBack: false, visited: undefined, scrolled: [] };
  return {
    mounted: () => state.section?.isConnected === true,
    section: (element: HTMLElement | null) => { state.section = element; },
    track: ({ target }: FocusEvent<HTMLElement>) => {
      state.last = target;
      state.automaticBack = false;
      const row = target.closest<HTMLElement>(ROW);
      if (row !== null) state.visited = { id: row.dataset.sheet, index: rowsOf(state).indexOf(row) };
    },
    open: (id: string) => {
      const shown = rowsOf(state);
      const index = shown.findIndex(row => row.dataset.sheet === id);
      state.visited = { id, index };
      if (document.activeElement === document.body) state.last = shown[index] ?? state.last;
      state.scrolled = state.section === null ? [] : scrolledAncestors(state.section);
    },
    list: (element: HTMLElement | null) => {
      if (element === null) return;
      restoreScroll(state);
      recoverList(state);
    },
    detail: (element: HTMLElement | null) => {
      if (element === null) return;
      enterDetail(state, element);
    },
    hold: () => holdDetail(state),
    failure: (element: HTMLElement | null) => focusFailure(state, element),
  };
}

export function useSheetView() {
  const [openId, setOpenId] = useViewState('spreadsheet', null);
  const wiring = useSpreadsheetWiringAdapter(true, openId, true);
  const [focus] = useState(createSheetFocus);
  const access = useSheetAccess(wiring.adapter, () => {
    const { catalogLoading, catalogRefreshing, catalogError } = wiring.adapter.snapshot();
    return focus.mounted() && !catalogLoading && !catalogRefreshing && !catalogError;
  });
  return { openId, setOpenId, wiring, focus, access };
}
