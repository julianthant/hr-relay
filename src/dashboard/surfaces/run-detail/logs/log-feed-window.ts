import type { KeyboardEvent } from "react";

export type Near = readonly [from: number, to: number, held: number];
export const EVERY_BLOCK: Near = [0, Infinity, -1];
export const NO_BLOCK: Near = [0, 0, -1];
const NEAR_VIEW = 600;

export const blockCells = (root: Element): HTMLElement[] => [...root.querySelectorAll<HTMLElement>("[data-log-block]")];

function firstCell(cells: readonly HTMLElement[], reached: (box: DOMRect) => boolean): number {
  let low = 0, high = cells.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (reached(cells[middle].getBoundingClientRect())) high = middle;
    else low = middle + 1;
  }
  return low;
}

export function blocksInReach(root: HTMLElement): Near {
  const cells = blockCells(root), view = root.getBoundingClientRect();
  const focused = root.ownerDocument.activeElement?.closest("[data-log-block]");
  return [firstCell(cells, box => box.bottom >= view.top - NEAR_VIEW), firstCell(cells, box => box.top > view.bottom + NEAR_VIEW),
    cells.findIndex(cell => cell === focused)];
}

export function keepHeights(root: HTMLElement, heights: Map<string, number>, [from, to, held]: Near): void {
  blockCells(root).forEach((cell, index) => {
    if (cell.firstChild && (index < from || index >= to) && index !== held) heights.set(cell.dataset.logBlock ?? "", cell.getBoundingClientRect().height);
  });
}

export function holdPlace(root: HTMLElement): () => void {
  const cells = blockCells(root), top = root.getBoundingClientRect().top;
  const cell = cells[firstCell(cells, box => box.bottom > top)];
  const before = cell?.getBoundingClientRect().top;
  return () => {
    const moved = cell === undefined ? 0 : cell.getBoundingClientRect().top - before;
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
