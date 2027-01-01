import { Radio as HeroRadio, RadioGroup as HeroRadioGroup, Switch as HeroSwitch } from "@heroui/react";
import { useId, type AriaAttributes, type ReactNode } from "react";
import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import { Check, Lock, Minus } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsFocus, dsMotion, dsRadius, dsText } from "../theme/tokens.js";

export function Checkbox({
  label,
  description,
  className,
  ...props
}: CheckboxPrimitive.CheckboxProps & { label: ReactNode; description?: ReactNode }) {
  const id = useId();
  const labelId = `${id}-label`;
  return (
    <div data-disabled={props.disabled || undefined} className={cn("ds-checkbox-row flex items-start gap-[var(--ds-space-base)]", className)}>
      <CheckboxPrimitive.Root
        id={id}
        {...props}
        aria-labelledby={labelId}
        className={cn(
          "ds-checkbox-control mt-px inline-flex size-4 shrink-0 cursor-pointer items-center justify-center border",
          "border-[color:var(--ds-control-border)] bg-[var(--ds-surface-2)]",
          "data-[state=checked]:border-transparent data-[state=checked]:bg-[var(--ds-accent)]",
          "data-[state=indeterminate]:border-transparent data-[state=indeterminate]:bg-[var(--ds-accent)]",
          "disabled:opacity-50",
          dsRadius.xs,
          dsFocus,
          dsMotion.fast,
        )}
      >
        <CheckboxPrimitive.Indicator className="flex items-center justify-center text-[color:var(--ds-accent-fg)]">
          {props.checked === "indeterminate" ? (
            <Minus aria-hidden className="size-3" strokeWidth={3} />
          ) : (
            <Check aria-hidden className="size-3" strokeWidth={3} />
          )}
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
      <label htmlFor={id} className="ds-checkbox-copy flex min-w-0 cursor-pointer flex-col">
        <span id={labelId} className={cn("ds-checkbox-label", dsText.ui, "text-[color:var(--ds-fg)]")}>
          {label}
        </span>
        {description && (
          <span className={cn("ds-checkbox-description", dsText.meta, "text-[color:var(--ds-fg-muted)]")}>{description}</span>
        )}
      </label>
    </div>
  );
}

export function RadioGroup<T extends string>({
  label,
  name,
  value,
  onValueChange,
  options,
  className,
}: {
  label: string;
  name: string;
  value: T;
  onValueChange: (value: T) => void;
  options: { value: T; label: ReactNode; description?: ReactNode; disabled?: boolean }[];
  className?: string;
}) {
  const labelId = useId();
  return (
    <HeroRadioGroup
      name={name}
      value={value}
      onChange={(next) => onValueChange(next as T)}
      aria-labelledby={labelId}
      className={cn("ds-radio-group flex min-w-0 flex-col gap-[var(--ds-space-snug)]", className)}
    >
      <span id={labelId} className={cn("ds-radio-legend", dsText.meta, "mb-[var(--ds-space-tight)] font-medium text-[color:var(--ds-fg-secondary)]")}>
        {label}
      </span>
      {options.map((option) => (
        <HeroRadio
          key={option.value}
          value={option.value}
          isDisabled={option.disabled}
          className={cn(
            "ds-radio-option group m-0 flex min-w-0 cursor-pointer items-start gap-[var(--ds-space-base)]",
            option.disabled && "opacity-50",
          )}
        >
          <HeroRadio.Control
            className={cn(
              "ds-radio-control mt-px size-4 shrink-0 cursor-pointer appearance-none rounded-full border",
              "border-[color:var(--ds-control-border)] bg-[var(--ds-surface-2)]",
              "group-data-[selected]:border-[length:var(--ds-border-w-emphasis)] group-data-[selected]:border-[color:var(--ds-accent)]",
              "group-data-[selected]:bg-[var(--ds-surface-page)]",
              dsFocus,
              dsMotion.fast,
            )}
          ><HeroRadio.Indicator /></HeroRadio.Control>
          <HeroRadio.Content className="ds-radio-copy flex min-w-0 flex-col">
            <span className={cn("ds-radio-label", dsText.ui, "text-[color:var(--ds-fg)]")}>{option.label}</span>
            {option.description && (
              <span className={cn("ds-radio-description", dsText.meta, "text-[color:var(--ds-fg-muted)]")}>
                {option.description}
              </span>
            )}
          </HeroRadio.Content>
        </HeroRadio>
      ))}
    </HeroRadioGroup>
  );
}

export function Switch({
  name,
  checked,
  onCheckedChange,
  label,
  description,
  disabled,
  className,
  hideLabel = false,
  locked = false,
  busy,
  "aria-describedby": describedBy,
}: Pick<AriaAttributes, "aria-describedby"> & {
  name?: string;
  hideLabel?: boolean;
  locked?: boolean;
  busy?: boolean;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <HeroSwitch aria-describedby={describedBy} inputRef={busy === undefined ? undefined : input => { if (input) input.ariaBusy = String(busy); }}
      name={name} isSelected={checked} onChange={onCheckedChange} isDisabled={disabled} className={cn(
        "ds-switch-row relative flex items-start gap-[var(--ds-space-base)] [&_span:has(>input)]:!absolute [&_span:has(>input)]:!z-10 [&_span:has(>input)]:!inset-0",
        "[&_span:has(>input)]:!m-0 [&_span:has(>input)]:!h-full [&_span:has(>input)]:!w-full [&_span:has(>input)]:![clip:auto] [&_span:has(>input)]:![clip-path:none]",
        "[&_span:has(>input)]:!overflow-visible [&_input]:!absolute [&_input]:!inset-0 [&_input]:!m-0 [&_input]:!h-full [&_input]:!w-full [&_input]:!opacity-0",
        className,
      )}>
      <HeroSwitch.Content className="ds-switch-content flex min-w-0 flex-1 flex-row-reverse items-center justify-between">
        <HeroSwitch.Control onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          if (!disabled) onCheckedChange(!checked);
        }} className={cn(
        "ds-switch-control relative inline-flex shrink-0 cursor-pointer items-center rounded-full border border-transparent",
        checked && "ds-switch-control-checked",
        dsFocus,
        dsMotion.fast,
        )}><HeroSwitch.Thumb className={cn(
        "ds-switch-thumb shrink-0 rounded-full shadow-[0_1px_2px_rgb(0_0_0/0.3)]",
        checked && "ds-switch-thumb-checked",
        )}>{locked && <Lock aria-hidden />}</HeroSwitch.Thumb></HeroSwitch.Control>
        <span className={cn("ds-switch-copy flex min-w-0 flex-1 flex-col", hideLabel && "sr-only")}>
          <span className={cn(dsText.ui, "text-[color:var(--ds-fg)]")}>{label}</span>
          {description && <span className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>{description}</span>}
        </span>
      </HeroSwitch.Content>
    </HeroSwitch>
  );
}
