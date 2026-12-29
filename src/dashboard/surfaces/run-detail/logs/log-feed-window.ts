import { useRef, useState, type KeyboardEvent, type RefObject } from "react";

export type Near = readonly [from: number, to: number, ...kept: number[]];
export const EVERY_BLOCK: Near = [0, Infinity];
export const NO_BLOCK: Near = [0, 0];
export const NEAR_VIEW = 600;
const AT_END_SLACK = 48;

export function useLogEnd(scroller: RefObject<HTMLDivElement | null>) {
  const [atEnd, setAtEnd] = useState(true);
  const decisionTop = useRef<number | undefined>(undefined);
  const measureEnd = (jumped = false) => {
    const root = scroller.current;
    if (!root) return;
    const remaining = root.scrollHeight - root.scrollTop - root.clientHeight;
    if (jumped || remaining > AT_END_SLACK) decisionTop.current = undefined;
    else if (!atEnd && root.querySelector("[data-decision-state] :focus-visible")) decisionTop.current = root.scrollTop;
    else if (decisionTop.current !== root.scrollTop) decisionTop.current = undefined;
    setAtEnd(remaining <= AT_END_SLACK && decisionTop.current === undefined);
  };
  return { atEnd, measureEnd };
}

export const blockCells = (root: Element): HTMLElement[] => [...root.querySelectorAll<HTMLElement>("[data-log-block]")];

function firstCell(cells: readonly HTMLElement[], reached: (cell: HTMLElement) => boolean): number {
  let low = 0, high = cells.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (reached(cells[middle])) high = middle;
    else low = middle + 1;
  }
  return low;
}

export function tabStart(root: HTMLElement | null, target: EventTarget): Element | undefined {
  return target instanceof Element && root?.contains(target) ? target.closest("[data-log-block]") ?? target : undefined;
}

function blocksAroundTab(cells: readonly HTMLElement[], stops: readonly number[], start: Element | undefined): number[] {
  const last = stops[stops.length - 1] ?? -1;
  if (!start?.isConnected) return [-1, -1, -1, last];
  const from = firstCell(cells, cell => (start.compareDocumentPosition(cell) & Node.DOCUMENT_POSITION_PRECEDING) === 0);
  const after = firstCell(cells, cell => (start.compareDocumentPosition(cell) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
  return [from < after ? from : -1, stops.findLast(stop => stop < from) ?? -1, stops.find(stop => stop >= after) ?? -1, last];
}

export function blocksInReach(root: HTMLElement, stops: readonly number[], start: Element | undefined): Near {
  const cells = blockCells(root), view = root.getBoundingClientRect();
  return [firstCell(cells, cell => cell.getBoundingClientRect().bottom >= view.top - NEAR_VIEW),
    firstCell(cells, cell => cell.getBoundingClientRect().top > view.bottom + NEAR_VIEW), ...blocksAroundTab(cells, stops, start)];
}

export function keepHeights(root: HTMLElement, heights: Map<string, number>, [from, to, ...kept]: Near): void {
  blockCells(root).forEach((cell, index) => {
    if (cell.firstChild && (index < from || index >= to) && !kept.includes(index)) heights.set(cell.dataset.logBlock ?? "", cell.getBoundingClientRect().height);
  });
}

export function holdPlace(root: HTMLElement): () => void {
  const cells = blockCells(root), view = root.getBoundingClientRect(), focused = root.ownerDocument.activeElement;
  const box = focused !== root && root.contains(focused) ? focused?.getBoundingClientRect() : undefined;
  const place = box && box.bottom > view.top && box.top < view.bottom ? focused
    : cells[firstCell(cells, cell => cell.getBoundingClientRect().bottom > view.top)];
  const before = place?.getBoundingClientRect().top ?? 0;
  return () => {
    const moved = place?.isConnected ? place.getBoundingClientRect().top - before : 0;
    if (moved) root.scrollTop += moved;
  };
}

export function placeViewport(root: HTMLElement, target: Element): void {
  root.scrollTop += target.getBoundingClientRect().top - root.getBoundingClientRect().top - Number.parseFloat(getComputedStyle(root).paddingTop || "0");
}

export function centreViewport(root: HTMLElement, target: Element): void {
  const box = target.getBoundingClientRect();
  root.scrollTop += box.top - root.getBoundingClientRect().top - (root.clientHeight - box.height) / 2;
}

export type LogEdge = "start" | "end";

function edgeOfKey({ key, metaKey, shiftKey }: KeyboardEvent): LogEdge | undefined {
  if (shiftKey) return undefined;
  if (key === "Home" || metaKey && key === "ArrowUp") return "start";
  return key === "End" || metaKey && key === "ArrowDown" ? "end" : undefined;
}

export function goToEdgeOnKey(event: KeyboardEvent<HTMLElement>, goTo: (edge: LogEdge) => void): void {
  const { target, currentTarget, defaultPrevented } = event, edge = edgeOfKey(event);
  if (edge === undefined || defaultPrevented || !(target instanceof Element) || !currentTarget.contains(target) || target.closest("input, textarea, select")) return;
  event.preventDefault();
  goTo(edge);
}
