import { useRef, useState } from "react";
import type { DailyRecordsQuery, DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import type { Snapshot } from "./daily-records-read.js";

type TodayInput = {
  owner: object; clockDay: string; served: DailyRecordsWire | undefined; opened: string | undefined;
  query: DailyRecordsQuery; select: (day: string) => void;
};
type Pressed = { owner: object; day: string; answered: boolean };

const later = (clockDay: string, servedDay = clockDay) => servedDay > clockDay ? servedDay : clockDay;

export function useRecordsToday({ owner, clockDay, served, opened, query, select }: TodayInput) {
  const [preferred, setPreferred] = useState<{ owner: object; clockDay: string; day: string }>();
  const pressed = useRef<Pressed | undefined>(opened === undefined ? undefined : { owner, day: opened, answered: false });
  const today = preferred?.owner === owner && preferred.clockDay === clockDay ? served?.today ?? preferred.day : later(clockDay, served?.today);
  const settled = (snapshot: Snapshot) => {
    const asked = pressed.current;
    pressed.current = undefined;
    if (!asked || asked.owner !== owner || query.from !== asked.day || query.to !== asked.day) return;
    const day = snapshot.failure?.kind === "future" ? snapshot.failure.today : asked.answered ? snapshot.value?.today : undefined;
    if (day === undefined || day === asked.day) return;
    setPreferred({ owner, clockDay, day });
    select(day);
  };
  const showToday = (reread: () => void) => {
    pressed.current = { owner, day: today, answered: true };
    const selected = query.from === today && query.to === today && query.offset === undefined && query.selectionDigest === undefined;
    if (selected) reread();
    else select(today);
  };
  const forget = () => { pressed.current = undefined; };
  return { today, settled, showToday, forget };
}
