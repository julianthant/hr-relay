import { useState } from "react";
import { useViewState, type ViewRoute } from "../../app/navigation/view-route-model.js";
import { activityRangeValue, parseActivityRange, type ActivityDateRange } from "./activity-model.js";

export type Section = "Runs" | "Workflows" | "Assistant";
type Ranges = NonNullable<ViewRoute["activityPeriods"]>;
export type ChangeRange = (range: string, periods: Ranges) => void;

export function usePeriods(range: string, today: string, onRange: ChangeRange, { routed, checking }: { routed: boolean; checking: boolean }) {
  const [choices, setChoices] = useViewState("activityPeriods", undefined);
  const [origin, setOrigin] = useViewState("activityOrigin", undefined);
  const [attempts, setAttempts] = useState<Record<string, number>>({});
  const missingDay = parseActivityRange("", today).refusal;
  const values = choices ?? { workflows: range, assistant: range };
  const resolve = (value: string, directBrowse = false) => {
    const parsed = parseActivityRange(value, today);
    const dates = parsed.refusal ? { from: "", to: "", refusal: parsed.refusal }
      : missingDay || (!directBrowse && parsed.to > today) ? { ...parsed, refusal: "Choose a valid date range" } : parsed;
    return { ...dates, waiting: checking && value === "", attempt: attempts[activityRangeValue(dates)] ?? 0 };
  };
  const primary = (drilling: boolean) => {
    const source = drilling ? origin : undefined;
    const request = resolve(source?.period ?? range, drilling && !source);
    return { source, request, enabled: !request.refusal && !request.waiting };
  };
  const retry = (dates: ActivityDateRange) => () => {
    const key = activityRangeValue(dates);
    setAttempts(current => ({ ...current, [key]: (current[key] ?? 0) + 1 }));
  };
  const change = (section: Section, next: ActivityDateRange) => {
    const value = activityRangeValue(next);
    const previous = parseActivityRange(range, today).refusal && !choices ? { workflows: "", assistant: "" } : values;
    const periods = section === "Runs" ? previous : { ...previous, [section === "Workflows" ? "workflows" : "assistant"]: value };
    if (!routed) setChoices(periods);
    if (routed || section === "Runs") onRange(section === "Runs" ? value : range, periods);
  };
  return { origin, setOrigin, primary, retry, change, workflows: resolve(values.workflows), assistant: resolve(values.assistant) };
}

export function useBrowseSelection() {
  const [route, setSelection] = useViewState('activityBrowse', null);
  const [query, setQuery] = useState(route?.query);
  const selection = route && query !== undefined ? { ...route, query } : route;
  return { selection, setSelection, setQuery };
}
