import { useEffect, useRef, useState } from "react";
import type { DailyRecordsQuery, DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import type { createRecordsRead } from "./daily-records-read.js";

type Store = ReturnType<typeof createRecordsRead>;
type TodayInput = {
  clockDay: string; served: DailyRecordsWire | undefined; opened: string | undefined;
  query: DailyRecordsQuery; snapshot: ReturnType<Store["snapshot"]>;
  select: (day: string) => void; reread: () => void;
};
type Pressed = { day: string; answered: boolean };

const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const later = (clockDay: string, servedDay = clockDay) => servedDay > clockDay ? servedDay : clockDay;

function serverDay({ day, answered }: Pressed, { snapshot, served }: TodayInput) {
  if (snapshot.failure) {
    if (snapshot.failure.kind !== "future") return undefined;
    return served && served.today < day ? served.today : dayBefore(day);
  }
  return answered ? snapshot.value?.today : undefined;
}

export function useRecordsToday(input: TodayInput) {
  const { clockDay, served, opened, query, snapshot, select, reread } = input;
  const [preferred, setPreferred] = useState<{ clockDay: string; day: string }>();
  const pressed = useRef<Pressed | undefined>(opened === undefined ? undefined : { day: opened, answered: false });
  const today = preferred?.clockDay === clockDay ? served?.today ?? preferred.day : later(clockDay, served?.today);
  useEffect(() => {
    const asked = pressed.current;
    if (!asked || snapshot.loading) return;
    pressed.current = undefined;
    if (query.from !== asked.day || query.to !== asked.day) return;
    const day = serverDay(asked, input);
    if (day === undefined || day === asked.day) return;
    setPreferred({ clockDay, day });
    select(day);
  });
  const showToday = () => {
    pressed.current = { day: today, answered: true };
    const selected = query.from === today && query.to === today && query.offset === undefined && query.selectionDigest === undefined;
    if (selected) reread();
    else select(today);
  };
  const forget = () => { pressed.current = undefined; };
  return { today, showToday, forget };
}
