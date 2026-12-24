import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { RunLogSearchResponse } from "../../../../models/dashboard/run-detail.js";
import { matchRanges, type LogStep } from "./log-feed-model.js";

export type SearchLogNotes = (query: string, signal: AbortSignal) => Promise<RunLogSearchResponse>;

type Found = Readonly<{ ranges: readonly Range[]; stepIds: ReadonlySet<string> }>;
type ServedSearch = Readonly<{ query: string; result?: RunLogSearchResponse }>;
type SearchScroll = Readonly<{
  scroller: RefObject<HTMLDivElement | null>;
  viewport: HTMLDivElement | null;
  headings: RefObject<Map<string, HTMLHeadingElement>>;
  reveal: (range: Range | undefined) => void;
}>;

const NOTHING_FOUND: Found = { ranges: [], stepIds: new Set() };
const MAX_SEARCH_LENGTH = 256;

function searchLog(root: HTMLElement | null, needle: string, served: ServedSearch | undefined, headings: ReadonlyMap<string, HTMLHeadingElement>): Found {
  const ranges = root && needle ? matchRanges(root, needle) : [];
  const indexed = new Set(served?.result?.indexedNoteIds);
  const matched = new Set(served?.result?.matchedNoteIds);
  const visible = ranges.filter(range => {
    const id = range.startContainer.parentElement?.closest<HTMLElement>("[data-log-note-message]")?.dataset.logNoteMessage;
    return id === undefined || !indexed.has(id) || matched.has(id);
  });
  const sections = new Set(visible.map(range => range.startContainer.parentElement?.closest("section")));
  const stepIds = new Set([...headings].filter(([, heading]) => sections.has(heading.closest("section"))).map(([stepId]) => stepId));
  return visible.length ? { ranges: visible, stepIds } : NOTHING_FOUND;
}

const indexedNotes = (steps: readonly LogStep[]): string => steps.flatMap(step => step.entries.flatMap(entry =>
  entry.kind === "note" && entry.indexedMessage ? [entry.id] : [])).join();

function useServedSearch(needle: string, steps: readonly LogStep[], searchNotes: SearchLogNotes | undefined) {
  const [servedSearch, setServedSearch] = useState<ServedSearch>();
  const searched = needle !== "";
  const noteIds = useMemo(() => searched ? indexedNotes(steps) : "", [searched, steps]);
  useEffect(() => {
    if (!needle || needle.length > MAX_SEARCH_LENGTH || searchNotes === undefined) return;
    const controller = new AbortController();
    void searchNotes(needle, controller.signal).then(result => {
      if (!controller.signal.aborted) setServedSearch({ query: needle, result });
    }, () => {
      if (!controller.signal.aborted) setServedSearch({ query: needle });
    });
    return () => controller.abort();
  }, [needle, searchNotes, noteIds]);
  return [servedSearch?.query === needle ? servedSearch : undefined, () => setServedSearch(undefined)] as const;
}

function useFoundRanges(needle: string, served: ServedSearch | undefined, { scroller, viewport, headings, reveal }: SearchScroll): Found {
  const [found, setFound] = useState<Found>(NOTHING_FOUND);
  const revealed = useRef("");
  useLayoutEffect(() => {
    const root = scroller.current;
    const search = () => {
      const next = searchLog(root, needle, served, headings.current);
      setFound(next);
      return next.ranges;
    };
    const ranges = search();
    if (revealed.current !== needle) { revealed.current = needle; reveal(ranges[0]); }
    if (!root || !needle) return;
    let frame: number | undefined;
    const observer = new MutationObserver(() => { if (frame !== undefined) cancelAnimationFrame(frame); frame = requestAnimationFrame(search); });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => { observer.disconnect(); if (frame !== undefined) cancelAnimationFrame(frame); };
  }, [needle, viewport, served]); // eslint-disable-line react-hooks/exhaustive-deps -- a new search moves to its first match; a log that grows while searched keeps the view
  return found;
}

function useMatchHighlights(found: Found, position: number): void {
  useEffect(() => {
    if (typeof CSS === "undefined" || !("highlights" in CSS) || !found.ranges.length) return;
    const current = found.ranges[position - 1];
    CSS.highlights.set("log-match", new Highlight(...found.ranges.filter(range => range !== current)));
    CSS.highlights.set("log-match-current", new Highlight(...(current ? [current] : [])));
    return () => { CSS.highlights.delete("log-match"); CSS.highlights.delete("log-match-current"); };
  }, [found, position]);
}

export function useLogSearch(needle: string, steps: readonly LogStep[], searchNotes: SearchLogNotes | undefined, scroll: SearchScroll) {
  const [active, setActive] = useState(0);
  const [served, resetServed] = useServedSearch(needle, steps, searchNotes);
  const found = useFoundRanges(needle, served, scroll);
  const total = found.ranges.length;
  const position = total === 0 ? 0 : Math.min(active, total - 1) + 1;
  useMatchHighlights(found, position);
  return {
    position, total, stepIds: found.stepIds, dimming: needle !== "" && total > 0,
    searchFailed: served !== undefined && served.result === undefined,
    reset: () => {
      resetServed();
      setActive(0);
    },
    step: (delta: 1 | -1) => {
      if (!total) return;
      const next = (position - 1 + delta + total) % total;
      setActive(next);
      scroll.reveal(found.ranges[next]);
    },
  };
}
