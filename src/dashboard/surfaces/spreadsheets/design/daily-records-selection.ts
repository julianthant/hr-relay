import { useCallback, useContext, useMemo, useState } from "react";
import { DailyRecordsViewSchema, type DailyRecordsQuery } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { useViewState } from "../../../app/navigation/view-route-model.js";
import { formatLocalDay } from "../../../lib/date-format.js";
import { ServedClockContext, useClockView } from "../../../state/served-clock.js";

const pacificDay = (instant: string) => formatLocalDay(instant, PACIFIC_TIME_ZONE);

export function useRecordsQuery() {
  const clock = useContext(ServedClockContext);
  const today = useClockView(clock, systemClock.now().toISOString(), pacificDay);
  const [selection, setSaved] = useViewState("dailyRecords", undefined, "replace");
  const [initial] = useState<NonNullable<typeof selection>>(() => ({ month: today.slice(0, 7), from: today, to: today }));
  const [opened] = useState(() => selection === undefined ? initial.from : undefined);
  const { month, from, to, workflow, outcome } = selection ?? initial;
  const saved = useMemo(() => ({ month, from, to, workflow, outcome }), [month, from, to, workflow, outcome]);
  const saveDefault = useCallback(() => setSaved(current => current ?? initial), [initial, setSaved]);
  const [local, setLocal] = useState<{ saved: typeof saved; query: DailyRecordsQuery }>();
  const draft: DailyRecordsQuery = local?.saved === saved ? local.query : saved;
  const query = useMemo<DailyRecordsQuery>(() => ({
    month: draft.month, from: draft.from, to: draft.to, workflow: draft.workflow, outcome: draft.outcome,
    offset: draft.offset, selectionDigest: draft.selectionDigest,
  }), [draft.month, draft.from, draft.to, draft.workflow, draft.outcome, draft.offset, draft.selectionDigest]);
  const change = (patch: Partial<typeof saved>) => {
    const { offset: _offset, selectionDigest: _digest, ...selection } = query;
    const next = { ...selection, ...patch };
    const parsed = DailyRecordsViewSchema.safeParse(next);
    setLocal({ saved, query: parsed.success ? parsed.data : next });
    if (parsed.success) setSaved(parsed.data);
  };
  const page = (offset: number, selectionDigest: DailyRecordsQuery["selectionDigest"]) =>
    setLocal({ saved, query: { ...saved, offset, selectionDigest } });
  return { query, today, opened, change, page, saveDefault };
}
