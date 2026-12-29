import { useCallback, useContext, useMemo, useRef, useState } from "react";
import { DailyRecordsViewSchema, type DailyRecordsQuery } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { useViewState, type ViewRoute } from "../../../app/navigation/view-route-model.js";
import { formatLocalDay } from "../../../lib/date-format.js";
import { sameDailyRecordsSelection, type DashboardClient } from "../../../client/index.js";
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

type RecordsSelection = NonNullable<ViewRoute["dailyRecords"]>;
const ANY_WORKFLOW = { workflow: undefined, workflowIds: undefined };
const ANY_RESULT = { outcome: undefined, outcomes: undefined };

function useKeptSelection({ month, from, to, workflow, workflowIds, outcome, outcomes, sort }: RecordsSelection): RecordsSelection {
  const next = { month, from, to, workflow, workflowIds, outcome, outcomes, sort };
  const kept = useRef<RecordsSelection>(next);
  if (kept.current.month !== month || !sameDailyRecordsSelection(kept.current, next)) kept.current = next;
  return kept.current;
}

function patched(selection: RecordsSelection, patch: Partial<RecordsSelection>): RecordsSelection {
  return {
    ...selection,
    ...("workflow" in patch || "workflowIds" in patch ? ANY_WORKFLOW : {}),
    ...("outcome" in patch || "outcomes" in patch ? ANY_RESULT : {}),
    ...patch,
  };
}

export function useRecordsQuery(client: DashboardClient) {
  const clock = useContext(ServedClockContext);
  const today = useClockView(clock, systemClock.now().toISOString(), pacificDay);
  const [selection, setSaved] = useViewState("dailyRecords", undefined, "replace");
  const [initial] = useState<RecordsSelection>(() => ({ month: today.slice(0, 7), from: today, to: today }));
  const [opened] = useState(() => selection === undefined ? initial.from : undefined);
  const { text, type, committed, pending } = useRecordsSearch(client, opened !== undefined);
  const saved = useKeptSelection(selection ?? initial);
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
  const filters = useKeptSelection(draft);
  const paged = local?.committed === committed;
  const search = committed.text || undefined;
  const offset = paged ? draft.offset : undefined;
  const selectionDigest = paged ? draft.selectionDigest : undefined;
  const query = useMemo<DailyRecordsQuery>(() => ({ ...filters, search, offset, selectionDigest }), [filters, search, offset, selectionDigest]);
  const change = (patch: Partial<RecordsSelection>) => {
    const next = patched(filters, patch);
    const parsed = DailyRecordsViewSchema.safeParse(next);
    setLocal({ saved, committed, query: parsed.success ? parsed.data : next });
    if (parsed.success) setSaved(parsed.data);
  };
  const page = (offset: number, selectionDigest: DailyRecordsQuery["selectionDigest"]) =>
    setLocal({ saved, committed, query: { ...saved, offset, selectionDigest } });
  return { query, pending, searchField: { text, type }, today, opened, change, page, saveDefault };
}
