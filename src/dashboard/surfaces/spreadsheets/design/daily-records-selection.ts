import { useContext, useState } from "react";
import { DailyRecordsViewSchema, type DailyRecordsQuery } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { useViewNavigation, useViewState } from "../../../app/navigation/view-route-model.js";
import { formatLocalDay } from "../../../lib/date-format.js";
import { ServedClockContext } from "../../../state/served-clock.js";

function initialQuery(now: string | Date) {
  const today = formatLocalDay(now, PACIFIC_TIME_ZONE);
  return { month: today.slice(0, 7), from: today, to: today };
}

export function useRecordsQuery() {
  const navigation = useViewNavigation();
  const clock = useContext(ServedClockContext);
  const [saved, setSaved] = useViewState("dailyRecords", () => initialQuery(clock?.current() ?? systemClock.now()), "replace");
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
  const remember = () => {
    if (navigation && navigation.view.dailyRecords === undefined) navigation.update({ dailyRecords: saved }, "replace");
  };
  return { query, change, page, remember };
}
