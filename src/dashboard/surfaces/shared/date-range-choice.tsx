import { ChoicePicker, DateInput } from "../../ds/ui.js";
import type { useDateRangeChoice } from "./date-range-choice-model.js";
import "./date-range-choice.css";

type DateRangeChoiceModel = ReturnType<typeof useDateRangeChoice>;

export function DateRangeChoice({ dates: { draft, range, value, options, choose, edit, finish } }: { dates: DateRangeChoiceModel }) {
  return <div className="flex flex-wrap items-end gap-x-2 gap-y-6">
    <ChoicePicker hideLabel label="Dates" className="min-w-[136px]" value={value} options={options} onChange={choose} />
    {draft && <div role="group" aria-label="Custom dates" className="date-range-fields flex gap-2">
      <DateInput name="from" label={{ text: "Start" }} value={draft.from} range={range}
        onChange={from => edit({ ...draft, from })} text={{ onCommit: from => finish({ ...draft, from }) }} />
      <DateInput name="to" label={{ text: "End" }} value={draft.to} range={range}
        onChange={to => edit({ ...draft, to })} text={{ onCommit: to => finish({ ...draft, to }) }} />
    </div>}
  </div>;
}

export function DateRangeProblem({ dates: { draft }, problem }: { dates: Pick<DateRangeChoiceModel, "draft">; problem: string | undefined }) {
  if (!draft) return null;
  return <p role="status" className={problem ? "m-0 basis-full text-[12px] leading-4 text-ui-secondary" : "sr-only"}>{problem}</p>;
}
