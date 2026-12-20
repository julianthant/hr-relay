import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import type { LogStep } from "./log-feed-model.js";

const JUMP_FRAMES = 10;
const AT_END_SLACK = 48;

type ScrollRefs = readonly [
  scroller: RefObject<HTMLDivElement | null>,
  list: RefObject<VirtuosoHandle | null>,
  headings: RefObject<Map<string, HTMLHeadingElement>>,
  entryTargets: RefObject<Map<string, HTMLDivElement>>,
  jumpFrame: RefObject<number | undefined>,
];

function placeViewport(root: HTMLElement, target: Element): void {
  root.scrollTop += target.getBoundingClientRect().top - root.getBoundingClientRect().top - Number.parseFloat(getComputedStyle(root).paddingTop || "0");
}

function cancelJump(jumpFrame: RefObject<number | undefined>): void {
  if (jumpFrame.current !== undefined) cancelAnimationFrame(jumpFrame.current);
}

function resolveJump(order: readonly LogStep[], stepId: string, entryId: string | undefined) {
  const index = order.findIndex(step => step.id === stepId);
  const step = order[index];
  if (!step) throw new Error("log-timeline-step-missing");
  const targetEntryId = entryId ?? (step.header === false ? step.entries[0]?.id : undefined);
  if (targetEntryId && !step.entries.some(entry => entry.id === targetEntryId)) throw new Error("log-navigation-entry-missing");
  return { index, entryTarget: Boolean(targetEntryId) && step.header === false, targetEntryId };
}

function settleJump(heading: HTMLHeadingElement | undefined, target: HTMLElement | undefined, root: HTMLElement | null, entryTarget: boolean): void {
  if (!heading) throw new Error("log-timeline-heading-missing");
  if (!target) throw new Error("log-navigation-target-missing");
  const section = heading.closest("section");
  if (!section) throw new Error("log-timeline-section-missing");
  if (!root) throw new Error("log-timeline-viewport-missing");
  placeViewport(root, entryTarget ? target : section);
  (target.querySelector<HTMLElement>("form[aria-label][tabindex=\"-1\"]") ?? target).focus({ preventScroll: true });
}

function startJump([scroller, list, headings, entryTargets, jumpFrame]: ScrollRefs, order: readonly LogStep[], stepId: string, entryId: string | undefined): void {
  const { index, entryTarget, targetEntryId } = resolveJump(order, stepId, entryId);
  cancelJump(jumpFrame);
  const land = (frames: number) => { jumpFrame.current = requestAnimationFrame(() => {
    const heading = headings.current.get(stepId);
    const target = heading && targetEntryId ? entryTargets.current.get(JSON.stringify([stepId, targetEntryId])) : heading;
    if (list.current && !target && frames > 0) { list.current.scrollToIndex({ index, align: "start" }); land(frames - 1); return; }
    settleJump(heading, target, scroller.current, entryTarget);
    jumpFrame.current = undefined;
  }); };
  land(JUMP_FRAMES);
}

function useInitialStepScroll([scroller, list, headings]: ScrollRefs, visual: readonly LogStep[], initialStepId: string | undefined | null, windowed: boolean) {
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
    placeViewport(root, section);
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

export function useLogScroll(visual: readonly LogStep[], windowed: boolean, initialStepId: string | undefined | null) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [atEnd, setAtEnd] = useState(true);
  const list = useRef<VirtuosoHandle>(null);
  const headings = useRef(new Map<string, HTMLHeadingElement>());
  const entryTargets = useRef(new Map<string, HTMLDivElement>());
  const jumpFrame = useRef<number | undefined>(undefined);
  const refs: ScrollRefs = [scroller, list, headings, entryTargets, jumpFrame];
  const attachScroller = useCallback((node: HTMLDivElement | null) => { scroller.current = node; setViewport(node); }, []);
  const opening = useInitialStepScroll(refs, visual, initialStepId, windowed);
  useEffect(() => () => cancelJump(jumpFrame), []);
  const measureEnd = () => { const node = scroller.current; if (node) setAtEnd(node.scrollHeight - node.scrollTop - node.clientHeight <= AT_END_SLACK); };
  useEffect(measureEnd, [visual]);
  const reveal = (range: Range | undefined) => {
    const view = scroller.current, match = range?.startContainer.parentElement;
    if (!view || !match) return;
    cancelJump(jumpFrame);
    const box = match.getBoundingClientRect();
    view.scrollTop += box.top - view.getBoundingClientRect().top - (view.clientHeight - box.height) / 2;
  };
  const goLatest = () => {
    opening.skip();
    cancelJump(jumpFrame);
    jumpFrame.current = undefined;
    list.current?.scrollToIndex({ index: "LAST", align: "end" });
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "instant" });
  };
  const jump = (stepId: string, entryId?: string) => {
    opening.skip();
    startJump(refs, visual, stepId, entryId);
  };
  const onScroll = () => {
    if (scroller.current?.scrollTop) opening.skip();
    measureEnd();
  };
  const listHeightChanged = (height: number) => {
    opening.heightChanged(height);
    measureEnd();
  };
  return { scroller, list, headings, entryTargets, viewport, atEnd, attachScroller, onScroll, listHeightChanged, skipOpening: opening.skip, reveal, goLatest, jump };
}
