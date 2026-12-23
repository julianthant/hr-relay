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
