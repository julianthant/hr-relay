import { useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DAILY_RECORD_RESULT_LABELS, DailyRecordSchema, DailyRecordsViewSchema, type DailyRecord, type DailyRecordsQuery } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { useViewState } from "../../../app/navigation/view-route-model.js";
import { formatLocalDay } from "../../../lib/date-format.js";
import type { DashboardClient } from "../../../client/index.js";
import { createPause } from "../../../state/row-wait.js";
import { ServedClockContext, useClockView } from "../../../state/served-clock.js";

export const RESULTS = DailyRecordSchema.shape.outcome.options.map(value => ({ value, label: DAILY_RECORD_RESULT_LABELS[value] }));

export function chosen<T>(single: T | undefined, group: T[] | undefined): T[] {
  return group ?? (single === undefined ? [] : [single]);
}

export function workflowPatch(values: DailyRecord["workflowId"][], sort: DailyRecordsQuery["sort"]) {
  const workflow = values.length === 1 ? values[0] : undefined;
  return {
    workflow, workflowIds: values.length > 1 ? values : undefined,
    sort: workflow && sort?.startsWith("workflow-") ? undefined : sort,
  };
}

const pacificDay = (instant: string) => formatLocalDay(instant, PACIFIC_TIME_ZONE);

const RECORDS_SEARCH_PAUSE_MS = 250;
const typedSearches = new WeakMap<DashboardClient, string>();

function createRecordsSearch(client: DashboardClient, fresh: boolean) {
  const text = fresh ? "" : typedSearches.get(client) ?? "";
  let snapshot = { text, committed: { text: text.trim() } };
  let notify: (() => void) | undefined;
  let due: number | undefined;
  const pause = createPause(RECORDS_SEARCH_PAUSE_MS);
  let reset = fresh;
  const schedule = () => {
    pause.stop();
    if (!notify || due === undefined || document.visibilityState === "hidden") return;
    const remaining = Math.ceil(due - systemClock.monotonicMs());
    if (remaining > 0) {
      pause.start(schedule, remaining);
      return;
    }
    due = undefined;
    snapshot = { ...snapshot, committed: { text: snapshot.text.trim() } };
    notify();
  };
  return {
    snapshot: () => snapshot,
    type(this: void, next: string) {
      if (snapshot.text === next) return;
      typedSearches.set(client, next);
      const words = next.trim();
      const committed = words === "" && snapshot.committed.text !== "" ? { text: "" } : snapshot.committed;
      snapshot = { text: next, committed };
      due = words === committed.text ? undefined : systemClock.monotonicMs() + RECORDS_SEARCH_PAUSE_MS;
      schedule();
      notify?.();
    },
    subscribe(this: void, listener: () => void) {
      if (reset) typedSearches.delete(client);
      reset = false;
      notify = listener;
      document.addEventListener("visibilitychange", schedule);
      schedule();
      return () => {
        notify = undefined;
        document.removeEventListener("visibilitychange", schedule);
        pause.stop();
      };
    },
  };
}

function useRecordsSearch(client: DashboardClient, fresh: boolean) {
  const store = useMemo(() => createRecordsSearch(client, fresh), [client, fresh]);
  const snapshot = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return { ...snapshot, type: store.type, typing: snapshot.text.trim() !== snapshot.committed.text };
}

function useSameGroup<T>(values: T[] | undefined) {
  const current = useRef(values);
  if (current.current?.length !== values?.length || values?.some((value, index) => value !== current.current?.[index])) {
    current.current = values;
  }
  return current.current;
}

export function useRecordsQuery(client: DashboardClient) {
  const clock = useContext(ServedClockContext);
  const today = useClockView(clock, systemClock.now().toISOString(), pacificDay);
  const [selection, setSaved] = useViewState("dailyRecords", undefined, "replace");
  const [initial] = useState<NonNullable<typeof selection>>(() => ({ month: today.slice(0, 7), from: today, to: today }));
  const [opened] = useState(() => selection === undefined ? initial.from : undefined);
  const { text, type, committed, typing } = useRecordsSearch(client, opened !== undefined);
  const { month, from, to, workflow, outcome, sort } = selection ?? initial;
  const workflowIds = useSameGroup(selection?.workflowIds);
  const outcomes = useSameGroup(selection?.outcomes);
  const saved = useMemo(() => ({ month, from, to, workflow, workflowIds, outcome, outcomes, sort }),
    [month, from, to, workflow, workflowIds, outcome, outcomes, sort]);
  const saveDefault = useCallback(() => setSaved(current => current ?? initial), [initial, setSaved]);
  const [local, setLocal] = useState<{ saved: typeof saved; committed: typeof committed; query: DailyRecordsQuery }>();
  const draft: DailyRecordsQuery = local?.saved === saved ? local.query : saved;
  const paged = local?.committed === committed;
  const search = committed.text || undefined;
  const offset = paged ? draft.offset : undefined;
  const selectionDigest = paged ? draft.selectionDigest : undefined;
  const query = useMemo<DailyRecordsQuery>(() => ({
    ...draft, search, offset, selectionDigest,
  }), [draft, search, offset, selectionDigest]);
  const change = (patch: Partial<typeof saved>) => {
    const { offset: _offset, selectionDigest: _digest, search: _search, ...selection } = query;
    const next = { ...selection, ...patch };
    const parsed = DailyRecordsViewSchema.safeParse(next);
    setLocal({ saved, committed, query: parsed.success ? parsed.data : next });
    if (parsed.success) setSaved(parsed.data);
  };
  const page = (offset: number, selectionDigest: DailyRecordsQuery["selectionDigest"]) =>
    setLocal({ saved, committed, query: { ...saved, offset, selectionDigest } });
  return { query, searchField: { text, type }, typing, today, opened, change, page, saveDefault };
}
