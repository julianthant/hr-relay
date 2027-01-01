import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { RunLogSearchResponse } from "../../../../models/dashboard/run-detail.js";
import { createPause } from "../../../state/row-wait.js";
import { SEARCH_PAUSE_MS } from "../../../state/search-wiring-adapter.js";
import type { LogStep } from "./log-feed-model.js";
import { BLOCK_ENTRIES, matchRanges, undrawnMatches } from "./log-feed-text.js";
import type { CaptureNames } from "./log-screenshots-model.js";
import type { Near } from "./log-feed-window.js";

export type SearchLogNotes = (query: string, signal: AbortSignal) => Promise<RunLogSearchResponse>;

type Match = Range | HTMLElement;
type Found = Readonly<{ matches: readonly Match[]; stepIds: ReadonlySet<string> }>;
type ServedSearch = Readonly<{ query: string; noteIds: string; searchNotes: SearchLogNotes; result?: RunLogSearchResponse }>;
type SearchFeed = Readonly<{ steps: readonly LogStep[]; names: CaptureNames }>;
type NoteSearch = Readonly<{ searchNotes: SearchLogNotes | undefined; suspended: boolean }>;
type SearchScroll = Readonly<{
  scroller: RefObject<HTMLDivElement | null>;
  viewport: HTMLDivElement | null;
  headings: RefObject<Map<string, HTMLHeadingElement>>;
  near: Near;
  reveal: (find: () => Element | null | undefined) => void;
}>;

const NOTHING_FOUND: Found = { matches: [], stepIds: new Set() };
const MAX_SEARCH_LENGTH = 256;

const elementOf = (match: Match | undefined) => match instanceof Range ? match.startContainer.parentElement : match;
const drawnRanges = (matches: readonly Match[]): Range[] => matches.filter(match => match instanceof Range);

function blocksByFirstEntry(steps: readonly LogStep[]): ReadonlyMap<string | undefined, readonly [step: LogStep, from: number]> {
  return new Map(steps.flatMap(step => step.entries.flatMap((entry, index) => index % BLOCK_ENTRIES ? [] : [[entry.id, [step, index]] as const])));
}

function searchLog(root: HTMLElement | null, needle: string, served: ServedSearch | undefined, { steps, names }: SearchFeed): Match[] {
  if (!root || !needle) return [];
  const indexed = new Set(served?.result?.indexedNoteIds), matched = new Set(served?.result?.matchedNoteIds);
  const hidden = (id: string) => indexed.has(id) && !matched.has(id);
  const blocks = blocksByFirstEntry(steps), text = needle.toLowerCase();
  return matchRanges<Match>(root, needle, node => {
    const block = blocks.get(node.dataset.logBlock);
    if (!block) return [];
    const [step, from] = block;
    const title = !from && step.header === false && step.title.toLowerCase().includes(text);
    const count = node.firstChild ? 0 : undrawnMatches(step, from, text, { hidden, names });
    return Array<HTMLElement>(count + Number(title)).fill(node);
  }).filter(match => {
    const id = match instanceof Range ? elementOf(match)?.closest<HTMLElement>("[data-log-note-message]")?.dataset.logNoteMessage : undefined;
    return id === undefined || !hidden(id);
  });
}

function matchedSteps(matches: readonly Match[], headings: ReadonlyMap<string, HTMLHeadingElement>): ReadonlySet<string> {
  const sections = new Set(matches.map(match => elementOf(match)?.closest("section")));
  return new Set([...headings].filter(([, heading]) => sections.has(heading.closest("section"))).map(([stepId]) => stepId));
}

const indexedNotes = (steps: readonly LogStep[]): string => steps.flatMap(step => step.entries.flatMap(entry =>
  entry.kind === "note" && entry.indexedMessage ? [entry.id] : [])).join();

function searchWhileVisible(read: (signal: AbortSignal) => Promise<RunLogSearchResponse>, settle: (result?: RunLogSearchResponse) => void): () => void {
  const pause = createPause(SEARCH_PAUSE_MS);
  let controller = new AbortController();
  const stop = () => {
    pause.stop();
    controller.abort();
  };
  const restart = () => {
    stop();
    if (document.visibilityState === "hidden") return;
    controller = new AbortController();
    const { signal } = controller;
    const finish = (result?: RunLogSearchResponse) => {
      if (signal.aborted) return;
      document.removeEventListener("visibilitychange", restart);
      settle(result);
    };
    pause.start(() => void read(signal).then(finish, () => finish()));
  };
  document.addEventListener("visibilitychange", restart);
  restart();
  return () => {
    document.removeEventListener("visibilitychange", restart);
    stop();
  };
}

function useServedSearch(needle: string, steps: readonly LogStep[], { searchNotes, suspended }: NoteSearch) {
  const [servedSearch, setServedSearch] = useState<ServedSearch>();
  const searched = needle !== "";
  const noteIds = useMemo(() => searched ? indexedNotes(steps) : "", [searched, steps]);
  const served = servedSearch?.query === needle && servedSearch.searchNotes === searchNotes ? servedSearch : undefined;
  const complete = served?.result !== undefined && served.noteIds === noteIds;
  useEffect(() => {
    if (!needle || needle.length > MAX_SEARCH_LENGTH || searchNotes === undefined || suspended || complete) return;
    return searchWhileVisible(signal => searchNotes(needle, signal), result => setServedSearch({ query: needle, noteIds, searchNotes, result }));
  }, [needle, searchNotes, noteIds, suspended, complete]);
  return [served, () => setServedSearch(undefined)] as const;
}

function useFound(find: () => Match[], needle: string, served: ServedSearch | undefined, { scroller, viewport, headings, near, reveal }: SearchScroll): Found {
  const [found, setFound] = useState<Found>(NOTHING_FOUND);
  const revealed = useRef("");
  useLayoutEffect(() => {
    const root = scroller.current;
    const search = () => {
      const matches = find();
      setFound(matches.length ? { matches, stepIds: matchedSteps(matches, headings.current) } : NOTHING_FOUND);
    };
    search();
    if (revealed.current !== needle) {
      revealed.current = needle;
      if (needle) reveal(() => elementOf(find()[0]));
    }
    if (!root || !needle) return;
    let frame: number | undefined;
    const observer = new MutationObserver(() => { if (frame !== undefined) cancelAnimationFrame(frame); frame = requestAnimationFrame(search); });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => { observer.disconnect(); if (frame !== undefined) cancelAnimationFrame(frame); };
  }, [needle, viewport, served, near]); // eslint-disable-line react-hooks/exhaustive-deps -- a new search moves to its first match; a log that grows while searched keeps the view
  return found;
}

function useMatchHighlights(found: Found, position: number): void {
  useEffect(() => {
    if (typeof CSS === "undefined" || !("highlights" in CSS) || !found.matches.length) return;
    const current = found.matches[position - 1];
    CSS.highlights.set("log-match", new Highlight(...drawnRanges(found.matches).filter(range => range !== current)));
    CSS.highlights.set("log-match-current", new Highlight(...(current instanceof Range ? [current] : [])));
    return () => { CSS.highlights.delete("log-match"); CSS.highlights.delete("log-match-current"); };
  }, [found, position]);
}

export function useLogSearch(needle: string, feed: SearchFeed, notes: NoteSearch, scroll: SearchScroll) {
  const [active, setActive] = useState(0);
  const [served, resetServed] = useServedSearch(needle, feed.steps, notes);
  const find = () => searchLog(scroll.scroller.current, needle, served, feed);
  const found = useFound(find, needle, served, scroll);
  const total = found.matches.length;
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
      scroll.reveal(() => elementOf(find()[next]));
    },
  };
}
