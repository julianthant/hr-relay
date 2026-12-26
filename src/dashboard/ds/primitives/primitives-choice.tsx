import { useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsIcon, dsText } from "../theme/tokens.js";
import { Button, Tooltip } from "./primitives-core.js";
import { useTabIndicator } from "./tab-indicator-model.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuTrigger } from "./dropdown-menu.js";
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from "./dropdown-menu-selection.js";

function ChoiceOptionText({ label, description }: { label: string; description: string | undefined }) {
  return <span className="flex min-w-0 flex-col gap-0.5"><span>{label}</span>{description && <span className="text-caption text-ui-muted">{description}</span>}</span>;
}

export function ChoicePicker({ label, value, options, onChange, disabled, hideLabel = false, className }: {
  label: string;
  value: string | undefined;
  options: readonly { value: string; label: string; description?: string }[];
  onChange: (value: string) => void;
  disabled?: boolean;
  hideLabel?: boolean;
  className?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const selected = options.find(option => option.value === value);
  if (value !== undefined && selected === undefined) throw new Error("CHOICE_PICKER_VALUE_UNAVAILABLE");
  return <div className={cn("ds-choice-picker flex min-w-0 flex-col gap-[var(--ds-space-tight)]", className)}>
    <label htmlFor={id} data-slot="label" className={cn("ds-field-label", dsText.meta, "font-medium text-[color:var(--ds-fg-secondary)]", hideLabel && "sr-only")}>{label}</label>
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip content={selected?.label ?? "Choose an answer"} whenCut><DropdownMenuTrigger asChild>
        <Button id={id} disabled={disabled} aria-label={selected === undefined ? label : `${selected.label} ${label}`} className="ds-menu-trigger w-full justify-between">
          <span className="min-w-0 flex-1 truncate text-left">{selected?.label ?? "Choose an answer"}</span>
          <ChevronDown aria-hidden data-icon="inline-end" className={cn(dsIcon.md, "shrink-0")} />
        </Button>
      </DropdownMenuTrigger></Tooltip>
      <DropdownMenuContent aria-label={label}>
        <DropdownMenuGroup><DropdownMenuRadioGroup value={value ?? ""} onValueChange={next => { onChange(next); setOpen(false); }}>
          {options.map(option => <DropdownMenuRadioItem key={option.value} value={option.value} aria-label={option.label} aria-description={option.description}>
            <ChoiceOptionText label={option.label} description={option.description} />
          </DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup></DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

export function SegmentedChoice<T extends string>({ label, value, options, onChange, hideLabel = false, disabled = false, busy }: {
  label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void; hideLabel?: boolean; disabled?: boolean; busy?: boolean;
}) {
  const name = useId();
  const list = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  useTabIndicator(list, thumb, "[data-segment]");
  return <fieldset disabled={disabled} className="min-w-0"><legend className={cn(dsText.meta, "mb-[var(--ds-space-tight)] font-medium text-[color:var(--ds-fg-secondary)]", hideLabel && "sr-only")}>{label}</legend>
    <div ref={list} className="ds-segment relative inline-flex h-7 items-center gap-[2px] rounded-[10px] p-[2px]">
      <span ref={thumb} aria-hidden="true" className="ds-segment-thumb" />
      {options.map(option => <label key={option.value} data-segment data-state={option.value === value ? "active" : "inactive"} className="relative h-full cursor-pointer">
        <input type="radio" aria-busy={busy} name={`${label}-${name}`} value={option.value} checked={option.value === value} onChange={() => onChange(option.value)} className="peer sr-only" />
        <span className="flex h-full items-center whitespace-nowrap rounded-[8px] px-[10px] text-[13px] leading-none text-[color:var(--ds-segment-fg)] transition-colors duration-[140ms] ease-out hover:text-[color:var(--ds-fg)] peer-checked:text-[color:var(--ds-fg)] peer-focus-visible:outline-2 peer-focus-visible:outline-[color:var(--ds-accent)] motion-reduce:transition-none">{option.label}</span>
      </label>)}
    </div>
  </fieldset>;
}
