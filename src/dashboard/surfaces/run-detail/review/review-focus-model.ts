import { useContext, useEffect, useRef, useState, type RefObject } from "react";
import { ReviewEscape } from "./review-escape.js";
import type { RecordReviewCard } from "./review-record-model.js";

const HEADING = "[data-ocr-review-heading]";

function focusRecord(body: RefObject<HTMLDivElement | null>, id: string | undefined, selector: string, preventScroll = false): void {
  const card = [...body.current?.querySelectorAll<HTMLElement>("[data-review-record-id]") ?? []].find(node => node.dataset.reviewRecordId === id);
  card?.querySelector<HTMLElement>(selector)?.focus({ preventScroll });
}

export function useReviewFocus({ runId, cards, requestedFocus }: { runId: string; cards: readonly RecordReviewCard[]; requestedFocus: string | undefined }) {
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
      else if (lastFullscreen.current !== undefined) focusRecord(body, lastFullscreen.current, 'button[aria-label="Full screen"]', true);
    });
    return () => cancelAnimationFrame(frame);
  }, [fullscreenId]);
  useEffect(() => {
    const id = requestedFocus ?? cards[0]?.record.id;
    const owner = JSON.stringify([runId, id]);
    if (focused.current === owner) return;
    const frame = requestAnimationFrame(() => {
      focusRecord(body, id, HEADING, requestedFocus === undefined);
      focused.current = owner;
    });
    return () => cancelAnimationFrame(frame);
  }, [runId, requestedFocus, cards]);
  return {
    body, fullscreen,
    enterFullscreen: (id: string) => setFullscreenId(id),
    exitFullscreen: () => setFullscreenId(undefined),
    trackFocus: (id: string) => { focusId.current = id; },
    refocus: () => { requestAnimationFrame(() => focusRecord(body, focusId.current, HEADING, true)); },
  };
}
