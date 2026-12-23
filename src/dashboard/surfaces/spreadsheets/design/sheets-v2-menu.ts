import { flushSync } from 'react-dom';
import { dsFocus } from '../../../ds/theme/tokens.js';

export const MENU = 'max-h-[280px] overflow-y-auto';
export const PANEL_ROW = `flex min-h-8 w-full items-center justify-between rounded-md pl-2 pr-1 text-left ds-text-ui ${dsFocus}`;

export function leaveWorksheetList(from: HTMLElement, leave: () => void) {
  const view = from.closest('section')?.parentElement;
  flushSync(leave);
  if (document.activeElement !== document.body) return;
  const preventScroll = document.documentElement.dataset.hubInput === 'pointer';
  view?.querySelector<HTMLElement>('button[aria-label="Worksheet"]')?.focus({ preventScroll });
}

export const TOOLBAR_TRACKS = {
  readOnly: ['grid-cols-[minmax(0,1fr)_auto]', 'grid-cols-[minmax(0,1fr)_280px_auto] @max-[640px]:grid-cols-[minmax(0,1fr)_auto]'],
  panel: ['grid-cols-[minmax(0,1fr)]', 'grid-cols-[minmax(0,1fr)_304px] @max-[640px]:grid-cols-[minmax(0,1fr)]'],
} as const;

export function keepPanelFocus(button: HTMLButtonElement | null) {
  const heading = button?.closest('aside')?.querySelector<HTMLElement>('h3');
  return () => { if (button !== null && document.activeElement === button) heading?.focus(); };
}
