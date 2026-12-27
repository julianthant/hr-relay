import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { VirtuosoHandle } from "react-virtuoso";
import type { LogStep } from "./log-feed-model.js";
import { BLOCK_ENTRIES } from "./log-feed-text.js";
import { atLogEnd, blockCells, blocksInReach, centreViewport, EVERY_BLOCK, goToEdgeOnKey, holdPlace, keepHeights, NO_BLOCK, placeViewport, tabStart, type LogEdge, type Near } from "./log-feed-window.js";

const JUMP_FRAMES = 10;

type ScrollRefs = readonly [
  scroller: RefObject<HTMLDivElement | null>,
  list: RefObject<VirtuosoHandle | null>,
  headings: RefObject<Map<string, HTMLHeadingElement>>,
  entryTargets: RefObject<Map<string, HTMLDivElement>>,
  jumpFrame: RefObject<number | undefined>,
  place: (put: () => void) => void,
];
type LogReach = "every" | "near" | "listed";

function cancelJump(jumpFrame: RefObject<number | undefined>): void {
  if (jumpFrame.current !== undefined) cancelAnimationFrame(jumpFrame.current);
}

function resolveJump(order: readonly LogStep[], stepId: string, entryId: string | undefined) {
  const index = order.findIndex(step => step.id === stepId);
  const step = order[index];
  if (!step) throw new Error("log-timeline-step-missing");
  const targetEntryId = entryId ?? (step.header === false ? step.entries[0]?.id : undefined);
  if (targetEntryId && !step.entries.some(entry => entry.id === targetEntryId)) throw new Error("log-navigation-entry-missing");
  const block = targetEntryId && step.entries[Math.floor(step.entries.findIndex(entry => entry.id === targetEntryId) / BLOCK_ENTRIES) * BLOCK_ENTRIES];
  return { index, targetEntryId, blockId: block ? block.id : undefined };
}

function settleJump(place: ScrollRefs[5], root: HTMLElement | null, heading: HTMLHeadingElement | undefined, target: HTMLElement | undefined): void {
  if (!heading) throw new Error("log-timeline-heading-missing");
  if (!target) throw new Error("log-navigation-target-missing");
  const section = heading.closest("section"), headed = heading.closest(".sr-only") === null;
  if (!section) throw new Error("log-timeline-section-missing");
  if (!root) throw new Error("log-timeline-viewport-missing");
  (target.querySelector<HTMLElement>("form[aria-label][tabindex=\"-1\"]") ?? target).focus({ preventScroll: true });
  place(() => {
    if (headed || target === heading) placeViewport(root, section);
    if (target.getBoundingClientRect().top > root.getBoundingClientRect().bottom || !headed && target !== heading) placeViewport(root, target);
  });
}

function startJump([scroller, list, headings, entryTargets, jumpFrame, place]: ScrollRefs, order: readonly LogStep[], stepId: string, entryId: string | undefined): void {
  const { index, targetEntryId, blockId } = resolveJump(order, stepId, entryId);
  cancelJump(jumpFrame);
  const land = (frames: number) => { jumpFrame.current = requestAnimationFrame(() => {
    const heading = headings.current.get(stepId);
    const target = heading && targetEntryId ? entryTargets.current.get(JSON.stringify([stepId, targetEntryId])) : heading;
    if (list.current && !target && frames > 0) { list.current.scrollToIndex({ index, align: "start" }); land(frames - 1); return; }
    const root = scroller.current;
    const cell = root === null || target !== undefined || frames === 0 ? undefined : blockCells(root).find(block => block.dataset.logBlock === blockId);
    if (root !== null && cell !== undefined) {
      flushSync(() => place(() => placeViewport(root, cell)));
      land(frames - 1);
      return;
    }
    flushSync(() => settleJump(place, root, heading, target));
    jumpFrame.current = undefined;
  }); };
  land(JUMP_FRAMES);
}

function useInitialStepScroll([scroller, list, headings, , , place]: ScrollRefs, visual: readonly LogStep[], initialStepId: string | undefined | null, windowed: boolean) {
  const settled = useRef(false);
  const listHeight = useRef(0);
  const skip = () => { settled.current = true; };
  const open = () => {
    if (settled.current || initialStepId === null) return;
    if (initialStepId === undefined) {
      skip();
      return;
    }
    const root = scroller.current;
    if (!root) return;
    if (windowed) {
      if (!list.current || !listHeight.current) return;
      const index = visual.findIndex(step => step.id === initialStepId);
      if (index < 0) throw new Error("log-initial-step-missing");
      skip();
      list.current.scrollToIndex({ index, align: "start" });
      return;
    }
    const section = headings.current.get(initialStepId)?.closest("section");
    if (!section) throw new Error("log-initial-step-missing");
    skip();
    place(() => placeViewport(root, section));
  };
  useEffect(() => {
    if (!windowed) listHeight.current = 0;
    open();
  });
  const heightChanged = (height: number) => {
    listHeight.current = height;
    open();
  };
  return { heightChanged, skip };
}

function useNearBlocks(scroller: RefObject<HTMLDivElement | null>, reach: LogReach, stops: readonly number[], measureEnd: () => void) {
  const [near, setNear] = useState(reach === "every" ? EVERY_BLOCK : NO_BLOCK);
  const [heights] = useState(() => new Map<string, number>());
  const shown = useRef<Near>(near);
  const held = useRef<(() => void) | undefined>(undefined);
  const start = useRef<Element | undefined>(undefined);
  const look = (hold?: () => void) => {
    const root = scroller.current;
    if (!root) return;
    const next = reach === "near" ? blocksInReach(root, stops, start.current) : reach === "every" ? EVERY_BLOCK : NO_BLOCK;
    if (!(hold && held.current) && next.every((value, index) => value === shown.current[index])) return;
    keepHeights(root, heights, next);
    held.current = hold ?? holdPlace(root);
    shown.current = next;
    setNear(next);
  };
  useLayoutEffect(() => {
    const hold = held.current;
    held.current = undefined;
    hold?.();
    look(hold);
    measureEnd();
  });
  const lookAgain = useCallback(() => setNear(([from, to, ...kept]) => [from, to, ...kept]), []);
  const onFocus = ({ target }: FocusEvent) => {
    start.current = tabStart(scroller.current, target) ?? start.current;
    look();
  };
  return { near, heights, look, lookAgain, onFocus };
}

function useScrollerNode(scroller: RefObject<HTMLDivElement | null>, resized: () => void) {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    scroller.current = node;
    setViewport(node);
    if (node === null) return undefined;
    const observer = new ResizeObserver(resized);
    observer.observe(node);
    return () => {
      observer.disconnect();
      scroller.current = null;
      setViewport(null);
    };
  }, [scroller, resized]);
  return { viewport, attachScroller };
}

export function useLogScroll(visual: readonly LogStep[], reach: LogReach, stops: readonly number[], initialStepId: string | undefined | null) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const [atEnd, setAtEnd] = useState(true);
  const list = useRef<VirtuosoHandle>(null);
  const headings = useRef(new Map<string, HTMLHeadingElement>());
  const entryTargets = useRef(new Map<string, HTMLDivElement>());
  const jumpFrame = useRef<number | undefined>(undefined);
  const measureEnd = () => { const node = scroller.current;
    if (node) setAtEnd(atLogEnd(node, atEnd)); };
  const { near, heights, look, lookAgain, onFocus } = useNearBlocks(scroller, reach, stops, measureEnd);
  const place = (put: () => void) => {
    put();
    look(put);
  };
  const refs: ScrollRefs = [scroller, list, headings, entryTargets, jumpFrame, place];
  const { viewport, attachScroller } = useScrollerNode(scroller, lookAgain);
  const opening = useInitialStepScroll(refs, visual, initialStepId, reach === "listed");
  useEffect(() => () => cancelJump(jumpFrame), []);
  const reveal = (find: () => Element | null | undefined) => {
    cancelJump(jumpFrame);
    place(() => {
      const root = scroller.current, match = find();
      if (root && match) centreViewport(root, match);
    });
  };
  const goTo = (edge: LogEdge) => {
    opening.skip();
    cancelJump(jumpFrame);
    jumpFrame.current = undefined;
    list.current?.scrollToIndex(edge === "end" ? { index: "LAST", align: "end" } : { index: 0, align: "start" });
    place(() => scroller.current?.scrollTo({ top: edge === "end" ? scroller.current.scrollHeight : 0, behavior: "instant" }));
  };
  const jump = (stepId: string, entryId?: string) => {
    opening.skip();
    startJump(refs, visual, stepId, entryId);
  };
  const onScroll = () => {
    if (scroller.current?.scrollTop) opening.skip();
    flushSync(() => look());
    measureEnd();
  };
  const listHeightChanged = (height: number) => {
    opening.heightChanged(height);
    measureEnd(); };
  const onKeyDown = reach === "every" ? undefined : (event: KeyboardEvent<HTMLElement>) => goToEdgeOnKey(event, goTo);
  return { scroller, list, headings, entryTargets, near, heights, viewport, atEnd, attachScroller, onScroll, onKeyDown, onFocus, listHeightChanged,
    skipOpening: opening.skip, reveal, goLatest: () => { scroller.current?.focus({ preventScroll: true });
      goTo("end");
      measureEnd(); }, jump };
}
