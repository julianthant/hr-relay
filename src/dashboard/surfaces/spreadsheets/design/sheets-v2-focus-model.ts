import { useRef, useState, type FocusEvent } from 'react';
import { useViewState } from '../../../app/navigation/view-route-model.js';
import { useSpreadsheetWiringAdapter } from '../../../state/spreadsheet-wiring-adapter.js';
import { useSheetAccess } from './sheets-v2-access-model.js';
import type { Mapping } from './sheets-v2-dataset-model.js';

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
  parked: boolean;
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
  return detail?.querySelector<HTMLElement>('[data-open-failure] [role="alert"] button') ?? undefined;
}

function place(state: SheetFocusState, target: HTMLElement) {
  state.last = target;
  target.focus({ preventScroll: true });
  state.parked = target === state.section;
}

function rowsOf(state: SheetFocusState): readonly HTMLElement[] {
  return state.section === null ? [] : [...state.section.querySelectorAll<HTMLElement>(ROW)];
}

function recoverList(state: SheetFocusState) {
  const { section, last, parked } = state;
  if (section === null) return;
  const active = document.activeElement;
  const lost = active === null || active === document.body;
  const needsRecovery = active === section ? parked : lost && last !== null && !last.isConnected;
  if (!needsRecovery) return;
  const search = section.querySelector<HTMLElement>(SEARCH);
  place(state, visitedRow(rowsOf(state), state.visited) ?? search ?? section);
}

function restoreScroll(state: SheetFocusState) {
  for (const { scroller, top } of state.scrolled) scroller.scrollTop = top;
  state.scrolled = [];
}

function enterDetail(state: SheetFocusState, element: HTMLElement) {
  if (state.detail === element) return;
  state.detail = element;
  const id = element.dataset.sheet;
  if (state.visited?.id !== id) state.visited = { id, index: -1 };
  for (const { scroller } of state.scrolled) scroller.scrollTop = 0;
  const active = document.activeElement;
  const parking = active === state.section && state.parked;
  if (active !== null && active !== document.body && !parking) return;
  const retry = retryButton(element);
  const target = retry ?? backButton(element);
  if (!target) return;
  place(state, target);
  state.automaticBack = retry === undefined;
}

function holdDetail(state: SheetFocusState) {
  const back = backButton(state.detail);
  const active = document.activeElement;
  if (back && (active === document.body || state.section?.contains(active))) {
    place(state, back);
    state.automaticBack = true;
  }
}

function focusFailure(state: SheetFocusState, element: HTMLElement | null) {
  const action = element?.querySelector<HTMLElement>('button');
  if (!action || !state.automaticBack || document.activeElement !== backButton(state.detail)) return;
  place(state, action);
}

function createSheetFocus() {
  const state: SheetFocusState = { section: null, detail: null, last: null, parked: false, automaticBack: false, visited: undefined, scrolled: [] };
  return {
    mounted: () => state.section?.isConnected === true,
    section: (element: HTMLElement | null) => { state.section = element; },
    track: ({ target }: FocusEvent<HTMLElement>) => {
      state.last = target;
      state.parked = false;
      state.automaticBack = false;
      const row = target.closest<HTMLElement>(ROW);
      if (row !== null) state.visited = { id: row.dataset.sheet, index: rowsOf(state).indexOf(row) };
    },
    pointer: () => {
      state.parked = false;
      state.automaticBack = false;
    },
    leave: () => {
      state.parked = document.activeElement === state.section;
      state.automaticBack = false;
    },
    open: (id: string) => {
      const shown = rowsOf(state);
      const index = shown.findIndex(row => row.dataset.sheet === id);
      state.visited = { id, index };
      state.parked = document.activeElement === state.section;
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
    columnSave: () => {
      if (!state.detail?.isConnected || document.activeElement !== document.body) return;
      const action = state.detail.querySelector<HTMLElement>('[data-column-save] button');
      if (action) place(state, action);
      else holdDetail(state);
    },
    failure: (element: HTMLElement | null) => focusFailure(state, element),
  };
}

export function useSheetView() {
  const [openId, setOpenId] = useViewState('spreadsheet', null);
  const wiring = useSpreadsheetWiringAdapter(true, openId, { showCatalog: true, pauseWhenHidden: true });
  const [focus] = useState(createSheetFocus);
  const access = useSheetAccess(wiring.adapter, openId, focus.mounted, () => {
    const { catalogLoading, catalogRefreshing, catalogError } = wiring.adapter.snapshot();
    return !catalogLoading && !catalogRefreshing && !catalogError;
  });
  return { openId, setOpenId, wiring, focus, access };
}

type ClearedPicker = { key: string; trigger: HTMLButtonElement; popup: HTMLElement | null; heading: HTMLElement };

export function panelTabIndex(hasControls: boolean | undefined) {
  return hasControls ? undefined : 0;
}

export function mappingPickerFinalFocus(trigger: HTMLButtonElement | null, popup: HTMLElement | null, interaction: string) {
  if (!trigger?.isConnected) return false;
  const { activeElement, body, documentElement } = trigger.ownerDocument;
  const keyboard = interaction ? interaction === 'keyboard' : documentElement.dataset.hubInput !== 'pointer';
  if (!keyboard) return false;
  return activeElement === body || activeElement === trigger || popup?.contains(activeElement) ? trigger : false;
}

function restoreClearedPicker(pending: { current: ClearedPicker | null }, picker: ClearedPicker, mapping: Mapping) {
  if (pending.current !== picker || picker.trigger.isConnected) return;
  pending.current = null;
  if (Object.hasOwn(mapping, picker.key) || !picker.heading.isConnected) return;
  const active = document.activeElement;
  if (active === document.body || picker.popup?.contains(active)) picker.heading.focus({ preventScroll: true });
}

export function useClearedMappingFocus(mapping: Mapping) {
  const pending = useRef<ClearedPicker | null>(null);
  const mappingRef = useRef(mapping);
  mappingRef.current = mapping;
  const picker = pending.current;
  if (picker !== null && !Object.hasOwn(mapping, picker.key)) {
    queueMicrotask(() => restoreClearedPicker(pending, picker, mappingRef.current));
  }
  return (key: string, trigger: HTMLButtonElement | null, popup: HTMLElement | null) => {
    const heading = trigger?.closest('aside')?.querySelector('h3');
    const active = document.activeElement;
    if (trigger && heading instanceof HTMLElement && (active === document.body || active === trigger || popup?.contains(active))) {
      pending.current = { key, trigger, popup, heading };
    }
  };
}
