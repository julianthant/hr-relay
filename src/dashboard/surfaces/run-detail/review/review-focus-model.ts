import { useCallback, useContext, useEffect, useRef, useState, type RefObject } from "react";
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
    if (!review?.isConnected) return;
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

type FocusedControl = { id: string; target: HTMLElement; dialog: Element | null; lostWhileDisabled: boolean };

function ownsRecovery(body: HTMLElement | null, dialog: Element | null) {
  return body?.isConnected && !body.closest('[inert], [aria-hidden="true"], [data-state="closed"]')
    && body.closest('[role="dialog"]') === dialog && (document.activeElement === document.body || document.activeElement === dialog);
}

function recoverControl(body: HTMLElement | null, control: RefObject<FocusedControl | undefined>, discarded: boolean) {
  const held = control.current;
  if (!held) return;
  const { id, target, dialog } = held;
  if (target.matches(":disabled")) held.lostWhileDisabled = true;
  if (target === document.activeElement) return;
  control.current = undefined;
  if (!ownsRecovery(body, dialog) || (target.isConnected && !held.lostWhileDisabled)) return;
  if (discarded || target.matches('[aria-label="Record selection"] [role="checkbox"]')) focusRecord(body, id, HEADING, true);
  else control.current = held;
}

function useRecordFocus(first: string | undefined) {
  const focusId = useRef(first);
  const control = useRef<FocusedControl>(undefined);
  return {
    focusId, control,
    trackFocus: (id: string, target: HTMLElement) => {
      if (!target.closest('[data-slot="dialog-footer"]')) focusId.current = id;
      control.current = target.closest('[data-review-fields], [data-slot="dialog-footer"]') && target.matches(CONTROL)
        ? { id, target, dialog: target.closest('[role="dialog"]'), lostWhileDisabled: false } : undefined;
    },
    trackBlur: (target: HTMLElement, next: EventTarget | null) => {
      const held = control.current;
      if (held?.target !== target) return;
      if (next === null && target.matches(":disabled")) held.lostWhileDisabled = true;
      else control.current = undefined;
    },
  };
}

export function useReviewFocus(runId: string, cards: readonly RecordReviewCard[], requestedFocus: string | undefined, discarded: boolean) {
  const body = useRef<HTMLDivElement>(null);
  const { focusId, control, trackFocus, trackBlur } = useRecordFocus(cards[0]?.record.id);
  const focused = useRef<string>(undefined);
  const lastFullscreen = useRef<string>(undefined);
  const escape = useContext(ReviewEscape);
  const [fullscreenId, setFullscreenId] = useState<string>();
  const fullscreen = cards.find(card => card.record.id === fullscreenId);
  const fullscreenRef = useCallback((node: HTMLElement | null) => {
    if (node === null || escape === undefined) return;
    const exit = () => setFullscreenId(undefined);
    escape.current = exit;
    return () => { if (escape.current === exit) escape.current = undefined; };
  }, [escape]);
  useEffect(() => {
    if (fullscreenId !== undefined) lastFullscreen.current = fullscreenId;
    const frame = requestAnimationFrame(() => {
      if (fullscreenId !== undefined) focusOpened(body.current?.parentElement?.querySelector<HTMLElement>('[data-review-fullscreen] button[aria-label="Exit full screen"]'));
      else if (lastFullscreen.current !== undefined) focusRecord(body.current, lastFullscreen.current, 'button[aria-label="Full screen"]', true);
    });
    return () => cancelAnimationFrame(frame);
  }, [fullscreenId]);
  useEffect(() => {
    const id = requestedFocus ?? cards[0]?.record.id;
    const owner = JSON.stringify([runId, id]);
    if (focused.current !== owner || fullscreen !== undefined || cards.some(card => card.selectionHeld)) control.current = undefined;
    if (fullscreen !== undefined) focused.current = owner;
    if (focused.current === owner) {
      recoverControl(body.current, control, discarded);
      return;
    }
    const frame = requestAnimationFrame(() => {
      focusRecord(body.current, id, HEADING, requestedFocus === undefined);
      focused.current = owner;
    });
    return () => cancelAnimationFrame(frame);
  }, [runId, requestedFocus, cards, fullscreen, discarded, control]);
  return {
    body, fullscreen, fullscreenRef,
    setFullscreen: setFullscreenId,
    trackFocus, trackBlur,
    openProblem: (id: string) => {
      const card = cards.find(candidate => candidate.record.id === id);
      if (card !== undefined) focusBlocker(body.current, card);
    },
    refocus: (trigger: EventTarget) => refocusRecord(body.current, focusId.current, trigger),
  };
}
