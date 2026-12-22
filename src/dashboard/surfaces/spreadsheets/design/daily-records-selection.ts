import { useContext, useEffect, useMemo, useState } from "react";
import { DailyRecordsViewSchema, type DailyRecordsQuery } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { useViewNavigation, useViewState } from "../../../app/navigation/view-route-model.js";
import { formatLocalDay } from "../../../lib/date-format.js";
import { ServedClockContext, useClockView } from "../../../state/served-clock.js";

const pacificDay = (instant: string) => formatLocalDay(instant, PACIFIC_TIME_ZONE);

export function useRecordsQuery() {
  const navigation = useViewNavigation();
  const clock = useContext(ServedClockContext);
  const today = useClockView(clock, systemClock.now().toISOString(), pacificDay);
  const [{ month, from, to, workflow, outcome }, setSaved] = useViewState("dailyRecords", () => ({
    month: today.slice(0, 7), from: today, to: today,
  }), "replace");
  const saved = useMemo(() => ({ month, from, to, workflow, outcome }), [month, from, to, workflow, outcome]);
  useEffect(() => {
    if (navigation && navigation.view.dailyRecords === undefined) navigation.update({ dailyRecords: saved }, "replace");
  }, [navigation, saved]);
  const [local, setLocal] = useState<{ saved: typeof saved; query: DailyRecordsQuery }>();
  const query: DailyRecordsQuery = local?.saved === saved ? local.query : saved;
  const change = (patch: Partial<typeof saved>) => {
    const { offset: _offset, selectionDigest: _digest, ...selection } = query;
    const next = { ...selection, ...patch };
    const parsed = DailyRecordsViewSchema.safeParse(next);
    if (parsed.success) {
      setLocal(undefined);
      setSaved(parsed.data);
    } else setLocal({ saved, query: next });
  };
  const page = (offset: number, selectionDigest: DailyRecordsQuery["selectionDigest"]) =>
    setLocal({ saved, query: { ...saved, offset, selectionDigest } });
  return { query, today, change, page };
}
