const CHECK_ROWS = "[data-intake-check]";
const OPEN_ROW = "[data-intake-open]";
const NEXT_PAGE = "[data-intake-next-page]:not(:disabled)";
const TAB_STOP = ':is(a[href], button, input:not([type="hidden"]), select, textarea, [tabindex]):not(:disabled)';

function canRestoreFocus(element: Element | null | undefined): element is HTMLElement {
  return element instanceof HTMLElement && element !== document.body && element.isConnected && !element.matches(":disabled");
}

function focusLost(): boolean {
  return !canRestoreFocus(document.activeElement);
}

function checkRowsAgain(holder: HTMLElement, trigger: Element | null): Element | null {
  return trigger?.matches(CHECK_ROWS) === true ? holder.parentElement?.querySelector(CHECK_ROWS) ?? null : null;
}

function openRowsAfter(editor: Element, dialog: Element): readonly Element[] {
  const rows = [...dialog.querySelectorAll(OPEN_ROW)];
  const next = rows.findIndex(row => (editor.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
  return next < 0 ? rows : [...rows.slice(next), ...rows.slice(0, next)];
}

function afterEditing(holder: HTMLElement, trigger: Element | null): () => Element | undefined {
  const editor = trigger?.closest("[data-intake-edit]");
  const dialog = holder.closest('[role="dialog"]');
  if (editor === null || editor === undefined || dialog === null) return () => undefined;
  const rows = openRowsAfter(editor, dialog);
  return () => rows.find(row => row.matches(OPEN_ROW) && canRestoreFocus(row))
    ?? dialog.querySelector(NEXT_PAGE) ?? dialog.querySelector(CHECK_ROWS) ?? undefined;
}

function hasNews(holder: HTMLElement): boolean {
  return holder.querySelector("[data-intake-problem]") !== null || Boolean(holder.querySelector('[role="status"]')?.textContent);
}

function settleFocus(holder: HTMLElement, trigger: Element | null, nextRow: () => Element | undefined): void {
  if (!holder.isConnected || (document.activeElement !== holder && !focusLost())) return;
  if (hasNews(holder)) {
    if (focusLost()) holder.focus();
    return;
  }
  [trigger === holder ? null : trigger, checkRowsAgain(holder, trigger), nextRow()].find(canRestoreFocus)?.focus();
  if (document.activeElement === holder || focusLost()) {
    holder.parentElement?.querySelector<HTMLElement>('[aria-current="step"] button')?.focus();
  }
}

function wrapTab(event: KeyboardEvent): void {
  const { currentTarget: holder, target } = event;
  if (event.key !== "Tab" || event.shiftKey || !(holder instanceof HTMLElement) || target !== holder) return;
  const stops = [...holder.closest('[role="dialog"]')?.querySelectorAll<HTMLElement>(TAB_STOP) ?? []].filter(stop => stop.tabIndex >= 0);
  if (stops.some(stop => (holder.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)) return;
  event.preventDefault();
  stops[0]?.focus();
}

export function holdStatusFocus(node: HTMLElement | null): (() => void) | undefined {
  const holder = node?.closest<HTMLElement>("[data-intake-status]");
  if (holder === null || holder === undefined) return undefined;
  const trigger = document.activeElement;
  const nextRow = afterEditing(holder, trigger);
  if (focusLost()) holder.focus();
  holder.addEventListener("keydown", wrapTab);
  return () => {
    holder.removeEventListener("keydown", wrapTab);
    queueMicrotask(() => settleFocus(holder, trigger, nextRow));
  };
}

export function returnToEditor(event: Event): void {
  const status = document.querySelector<HTMLElement>("[data-intake-status]");
  const news = status !== null && hasNews(status) ? status : null;
  const target = document.querySelector<HTMLElement>("[data-intake-edit] input:not(:disabled)") ?? news;
  if (target === null) return;
  event.preventDefault();
  target.focus();
}
