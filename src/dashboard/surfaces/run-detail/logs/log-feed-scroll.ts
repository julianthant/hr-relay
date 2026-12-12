import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import type { LogStep } from "./log-feed-model.js";

const JUMP_FRAMES = 10;
const AT_END_SLACK = 48;

type ScrollRefs = Readonly<{
  scroller: RefObject<HTMLDivElement | null>;
  list: RefObject<VirtuosoHandle | null>;
  headings: RefObject<Map<string, HTMLHeadingElement>>;
  entryTargets: RefObject<Map<string, HTMLDivElement>>;
  jumpFrame: RefObject<number | undefined>;
}>;

function placeViewport(root: HTMLElement, target: Element): void {
  root.scrollTop += target.getBoundingClientRect().top - root.getBoundingClientRect().top - Number.parseFloat(getComputedStyle(root).paddingTop || "0");
}

function cancelJump(refs: ScrollRefs): void {
  if (refs.jumpFrame.current !== undefined) cancelAnimationFrame(refs.jumpFrame.current);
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

function startJump(refs: ScrollRefs, order: readonly LogStep[], stepId: string, entryId: string | undefined): void {
  const { index, entryTarget, targetEntryId } = resolveJump(order, stepId, entryId);
  cancelJump(refs);
  const land = (frames: number) => { refs.jumpFrame.current = requestAnimationFrame(() => {
    const heading = refs.headings.current.get(stepId);
    const target = heading && targetEntryId ? refs.entryTargets.current.get(JSON.stringify([stepId, targetEntryId])) : heading;
    if (refs.list.current && !target && frames > 0) { refs.list.current.scrollToIndex({ index, align: "start" }); land(frames - 1); return; }
    settleJump(heading, target, refs.scroller.current, entryTarget);
    refs.jumpFrame.current = undefined;
  }); };
  land(JUMP_FRAMES);
}

function useInitialStepScroll(refs: ScrollRefs, initialStepId: string | undefined, windowed: boolean): void {
  useEffect(() => {
    if (!initialStepId || refs.list.current || windowed) return;
    const section = refs.headings.current.get(initialStepId)?.closest("section");
    const root = refs.scroller.current;
    if (!section || !root) throw new Error("log-initial-step-missing");
    placeViewport(root, section);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a log that grows past the window must not jump back to the initial step
  }, [initialStepId]);
}

export function useLogScroll({ visual, windowed, initialStepId }: { visual: readonly LogStep[]; windowed: boolean; initialStepId?: string }) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [atEnd, setAtEnd] = useState(true);
  const list = useRef<VirtuosoHandle>(null);
  const headings = useRef(new Map<string, HTMLHeadingElement>());
  const entryTargets = useRef(new Map<string, HTMLDivElement>());
  const jumpFrame = useRef<number | undefined>(undefined);
  const refs: ScrollRefs = { scroller, list, headings, entryTargets, jumpFrame };
  const attachScroller = useCallback((node: HTMLDivElement | null) => { scroller.current = node; setViewport(node); }, []);
  useInitialStepScroll(refs, initialStepId, windowed);
  useEffect(() => () => { if (jumpFrame.current !== undefined) cancelAnimationFrame(jumpFrame.current); }, []);
  const measureEnd = () => { const node = scroller.current; if (node) setAtEnd(node.scrollHeight - node.scrollTop - node.clientHeight <= AT_END_SLACK); };
  useEffect(measureEnd, [visual]);
  const reveal = (range: Range | undefined) => {
    const view = scroller.current, match = range?.startContainer.parentElement;
    if (!view || !match) return;
    cancelJump(refs);
    const box = match.getBoundingClientRect();
    view.scrollTop += box.top - view.getBoundingClientRect().top - (view.clientHeight - box.height) / 2;
  };
  const goLatest = () => {
    cancelJump(refs);
    refs.jumpFrame.current = undefined;
    refs.list.current?.scrollToIndex({ index: "LAST", align: "end" });
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "instant" });
  };
  return { ...refs, viewport, atEnd, attachScroller, measureEnd, reveal, goLatest, jump: (stepId: string, entryId?: string) => startJump(refs, visual, stepId, entryId) };
}
