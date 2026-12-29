import { useRef, type RefObject } from "react";
import { ChevronDown } from "lucide-react";
import {
  Button, DateInput, DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
  Popover, PopoverAnchor, PopoverContent,
} from "../../ds/ui.js";
import { focusReturn } from "../../ds/primitives/primitives-date-entry.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { datesLabel, focusTurnedMonth, type useDateRangeChoice } from "./date-range-choice-model.js";
import "./date-range-choice.css";

type DateRangeChoiceModel = ReturnType<typeof useDateRangeChoice>;

function DateRangeMenu({ dates, trigger }: { dates: DateRangeChoiceModel; trigger: RefObject<HTMLButtonElement | null> }) {
  const { value, options, choose, editing } = dates;
  const label = datesLabel(dates);
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button ref={trigger} aria-label={`${label} Dates`} className="ds-menu-trigger min-w-[148px] justify-between"
      iconAfter={<ChevronDown aria-hidden className={dsIcon.md} />}>{label}</Button></DropdownMenuTrigger>
    <DropdownMenuContent aria-label="Dates" finalFocus={editing ? false : undefined}><DropdownMenuGroup><DropdownMenuRadioGroup value={value ?? ""} onValueChange={choose}>
      {options.map(option => <DropdownMenuRadioItem closeOnClick key={option.value} value={option.value} aria-label={option.label}>{option.label}</DropdownMenuRadioItem>)}
    </DropdownMenuRadioGroup></DropdownMenuGroup></DropdownMenuContent>
  </DropdownMenu>;
}

export function DateRangePicker({ dates, problem }: { dates: DateRangeChoiceModel; problem: string | undefined }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const { editing, close } = dates;
  return <Popover open={editing} onOpenChange={open => { if (!open) close(true); }}>
    <PopoverAnchor asChild><span className="inline-flex"><DateRangeMenu dates={dates} trigger={trigger} /></span></PopoverAnchor>
    <PopoverContent title="Custom date" hideTitle hideClose align="start" className="!w-auto" onCloseAutoFocus={focusReturn(trigger)}
      onEscapeKeyDown={event => {
        event.preventDefault();
        close(false);
      }}>
      {editing && <div className="flex flex-col gap-2 p-2 [--ds-row-control-h:32px]" onClickCapture={focusTurnedMonth}>
        <DateRangeFields dates={dates} inline />
        <DateRangeProblem dates={dates} problem={problem} />
      </div>}
    </PopoverContent>
  </Popover>;
}

export function DateRangeFields({ dates: { draft, range, edit, finish }, inline = false }: { dates: DateRangeChoiceModel; inline?: boolean }) {
  if (!draft) return null;
  return <div role="group" aria-label="Custom dates" className={`${inline ? "date-range-line" : "date-range-fields"} flex gap-2`}>
    <DateInput name="from" label={{ text: "Start", inline }} value={draft.from} range={range}
      onChange={from => edit({ ...draft, from })} text={{ onCommit: from => finish({ ...draft, from }) }} />
    <DateInput name="to" label={{ text: "End", inline }} value={draft.to} range={range}
      onChange={to => edit({ ...draft, to })} text={{ onCommit: to => finish({ ...draft, to }) }} />
  </div>;
}

export function DateRangeProblem({ dates: { draft }, problem }: { dates: Pick<DateRangeChoiceModel, "draft">; problem: string | undefined }) {
  if (!draft) return null;
  return <p role="status" className={problem ? "m-0 basis-full text-[12px] leading-4 text-ui-secondary" : "sr-only"}>{problem}</p>;
}
