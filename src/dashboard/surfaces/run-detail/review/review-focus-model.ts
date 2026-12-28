import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { focusOpened } from "../../../lib/opened-focus.js";
import { ReviewEscape } from "./review-escape.js";
import type { RecordReviewCard } from "./review-record-model.js";

const HEADING = "[data-ocr-review-heading]";
const CONTROL = "input:not([disabled]):not([type=hidden]), textarea:not([disabled]), button:not([disabled])";

function reviewCard(body: HTMLElement | null, id: string | undefined): HTMLElement | undefined {
  return [...body?.querySelectorAll<HTMLElement>("[data-review-record-id]") ?? []].find(node => node.dataset.reviewRecordId === id);
}

export function focusFirstProblem(card: HTMLElement | null | undefined, problem = "[data-review-problem]"): void {
  const field = card?.querySelector<HTMLElement>(problem);
  const target = field?.querySelector<HTMLElement>(CONTROL) ?? field ?? card?.querySelector<HTMLElement>(HEADING);
  target?.focus();
}

function focusRecord(body: HTMLElement | null, id: string | undefined, selector: string, keepScroll = false): void {
  const card = reviewCard(body, id);
  const target = card?.querySelector<HTMLElement>(selector);
  focusOpened(target);
  if (body !== null && card !== undefined && target && !keepScroll) body.scrollTop = card.offsetTop;
}

function focusBlocker(body: HTMLElement | null, { record, approvalError }: RecordReviewCard): void {
  focusRecord(body, record.id, HEADING);
  if (record.unconfirmed === undefined && approvalError === undefined) focusFirstProblem(reviewCard(body, record.id), '[data-review-problem="Needs review"]');
}

export function refocusRecord(review: HTMLElement | null, id: string | undefined, trigger: EventTarget): void {
  const previous = document.activeElement;
  const dialog = previous === trigger ? review?.closest('[role="dialog"]') : undefined;
  requestAnimationFrame(() => {
    const active = document.activeElement;
    const stranded = active !== null && active === dialog
      && (previous?.isConnected === false || (previous instanceof HTMLButtonElement && previous.disabled && active.contains(previous)));
    if (active === previous || active === document.body || stranded) focusRecord(review, id, HEADING, true);
  });
}

export function useHeadingFocusOnSwap() {
  const held = useRef(false);
  return useCallback((content: HTMLElement | null) => {
    if (held.current) focusOpened(content?.querySelector<HTMLElement>(HEADING));
    return () => { held.current = content?.contains(document.activeElement) === true; };
  }, []);
}

export function useReviewFocus(runId: string, cards: readonly RecordReviewCard[], requestedFocus: string | undefined) {
  const body = useRef<HTMLDivElement>(null);
  const focusId = useRef(cards[0]?.record.id);
  const focused = useRef<string>(undefined);
  const lastFullscreen = useRef<string>(undefined);
  const escape = useContext(ReviewEscape);
  const [fullscreenId, setFullscreenId] = useState<string>();
  const fullscreen = cards.find(card => card.record.id === fullscreenId);
  useEffect(() => {
    if (escape === undefined) return;
    escape.current = fullscreen === undefined ? undefined : () => setFullscreenId(undefined);
    return () => { escape.current = undefined; };
  }, [escape, fullscreen]);
  useEffect(() => {
    if (fullscreenId !== undefined) lastFullscreen.current = fullscreenId;
    const frame = requestAnimationFrame(() => {
      if (fullscreenId !== undefined) body.current?.parentElement?.querySelector<HTMLElement>('[data-review-fullscreen] button[aria-label="Exit full screen"]')?.focus();
      else if (lastFullscreen.current !== undefined) focusRecord(body.current, lastFullscreen.current, 'button[aria-label="Full screen"]', true);
    });
    return () => cancelAnimationFrame(frame);
  }, [fullscreenId]);
  useEffect(() => {
    const id = requestedFocus ?? cards[0]?.record.id;
    const owner = JSON.stringify([runId, id]);
    if (focused.current === owner) return;
    const frame = requestAnimationFrame(() => {
      focusRecord(body.current, id, HEADING, requestedFocus === undefined);
      focused.current = owner;
    });
    return () => cancelAnimationFrame(frame);
  }, [runId, requestedFocus, cards]);
  return {
    body, fullscreen,
    setFullscreen: setFullscreenId,
    trackFocus: (id: string) => { focusId.current = id; },
    openProblem: (id: string) => {
      const card = cards.find(candidate => candidate.record.id === id);
      if (card !== undefined) focusBlocker(body.current, card);
    },
    refocus: (trigger: EventTarget) => refocusRecord(body.current, focusId.current, trigger),
  };
}
