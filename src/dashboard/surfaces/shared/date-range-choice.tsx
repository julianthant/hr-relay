import { ChoicePicker, DateInput } from "../../ds/ui.js";
import { focusTurnedMonth, type useDateRangeChoice } from "./date-range-choice-model.js";
import "./date-range-choice.css";

type DateRangeChoiceModel = ReturnType<typeof useDateRangeChoice>;

export function DateRangePicker({ dates: { value, options, choose } }: { dates: Pick<DateRangeChoiceModel, "value" | "options" | "choose"> }) {
  return <ChoicePicker hideLabel label="Dates" className="min-w-[136px]" value={value} options={options} onChange={choose} />;
}

export function DateRangeFields({ dates: { draft, range, edit, finish }, inline = false }: { dates: DateRangeChoiceModel; inline?: boolean }) {
  if (!draft) return null;
  return <div role="group" aria-label="Custom dates" className={`${inline ? "date-range-line" : "date-range-fields"} flex gap-2`} onClickCapture={focusTurnedMonth}>
    <DateInput name="from" label={{ text: "Start", inline }} value={draft.from} range={range}
      onChange={from => edit({ ...draft, from })} text={{ onCommit: from => finish({ ...draft, from }) }} />
    <DateInput name="to" label={{ text: "End", inline }} value={draft.to} range={range}
      onChange={to => edit({ ...draft, to })} text={{ onCommit: to => finish({ ...draft, to }) }} />
  </div>;
}

export function DateRangeChoice({ dates }: { dates: DateRangeChoiceModel }) {
  return <div className="flex flex-wrap items-end gap-x-2 gap-y-6">
    <DateRangePicker dates={dates} />
    <DateRangeFields dates={dates} />
  </div>;
}

export function DateRangeProblem({ dates: { draft }, problem }: { dates: Pick<DateRangeChoiceModel, "draft">; problem: string | undefined }) {
  if (!draft) return null;
  return <p role="status" className={problem ? "m-0 basis-full text-[12px] leading-4 text-ui-secondary" : "sr-only"}>{problem}</p>;
}
