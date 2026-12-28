import { useCallback, useContext, useMemo, useRef, useState } from "react";
import { DailyRecordsViewSchema, type DailyRecordsQuery } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { useViewState } from "../../../app/navigation/view-route-model.js";
import { formatLocalDay } from "../../../lib/date-format.js";
import type { DashboardClient } from "../../../client/index.js";
import { createPause } from "../../../state/row-wait.js";
import { ServedClockContext, useClockView } from "../../../state/served-clock.js";

const pacificDay = (instant: string) => formatLocalDay(instant, PACIFIC_TIME_ZONE);

const RECORDS_SEARCH_PAUSE_MS = 250;
const typedSearches = new WeakMap<DashboardClient, string>();

function useRecordsSearch(client: DashboardClient, fresh: boolean) {
  const [text, setText] = useState(() => fresh ? "" : typedSearches.get(client) ?? "");
  const [search, setSearch] = useState(() => ({ text: text.trim() }));
  const waitForSearch = useCallback(() => {
    const words = text.trim();
    const pause = createPause(RECORDS_SEARCH_PAUSE_MS);
    const sync = () => {
      if (document.visibilityState === "hidden") pause.stop();
      else if (!pause.waiting()) pause.start(() => {
        if (document.visibilityState !== "hidden") setSearch({ text: words });
      });
    };
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      document.removeEventListener("visibilitychange", sync);
      pause.stop();
    };
  }, [text]);
  const type = (next: string) => {
    typedSearches.set(client, next);
    setText(next);
    if (!next.trim()) setSearch(current => current.text === "" ? current : { text: "" });
  };
  return { text, type, committed: search, pending: text.trim() !== search.text ? waitForSearch : undefined };
}

export function useRecordsQuery(client: DashboardClient) {
  const clock = useContext(ServedClockContext);
  const today = useClockView(clock, systemClock.now().toISOString(), pacificDay);
  const [selection, setSaved] = useViewState("dailyRecords", undefined, "replace");
  const [initial] = useState<NonNullable<typeof selection>>(() => ({ month: today.slice(0, 7), from: today, to: today }));
  const [opened] = useState(() => selection === undefined ? initial.from : undefined);
  const { text, type, committed, pending } = useRecordsSearch(client, opened !== undefined);
  const { month, from, to, workflow, outcome } = selection ?? initial;
  const saved = useMemo(() => ({ month, from, to, workflow, outcome }), [month, from, to, workflow, outcome]);
  const resetSearch = useRef(opened !== undefined);
  const saveDefault = useCallback(() => {
    if (resetSearch.current) {
      typedSearches.delete(client);
      resetSearch.current = false;
    }
    setSaved(current => current ?? initial);
  }, [client, initial, setSaved]);
  const [local, setLocal] = useState<{ saved: typeof saved; committed: typeof committed; query: DailyRecordsQuery }>();
  const draft: DailyRecordsQuery = local?.saved === saved ? local.query : saved;
  const paged = local?.committed === committed;
  const search = committed.text || undefined;
  const offset = paged ? draft.offset : undefined;
  const selectionDigest = paged ? draft.selectionDigest : undefined;
  const query = useMemo<DailyRecordsQuery>(() => ({
    month: draft.month, from: draft.from, to: draft.to, workflow: draft.workflow, outcome: draft.outcome,
    search, offset, selectionDigest,
  }), [draft.month, draft.from, draft.to, draft.workflow, draft.outcome, search, offset, selectionDigest]);
  const change = (patch: Partial<typeof saved>) => {
    const { offset: _offset, selectionDigest: _digest, search: _search, ...selection } = query;
    const next = { ...selection, ...patch };
    const parsed = DailyRecordsViewSchema.safeParse(next);
    setLocal({ saved, committed, query: parsed.success ? parsed.data : next });
    if (parsed.success) setSaved(parsed.data);
  };
  const page = (offset: number, selectionDigest: DailyRecordsQuery["selectionDigest"]) =>
    setLocal({ saved, committed, query: { ...saved, offset, selectionDigest } });
  return { query, pending, searchField: { text, type }, today, opened, change, page, saveDefault };
}
