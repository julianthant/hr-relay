import { Input as HeroInput, SearchField as HeroSearchField, TextArea as HeroTextArea } from "@heroui/react";
import { forwardRef, useId, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from "react";
import { X } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsText } from "../theme/tokens.js";
import { INPUT_HEIGHT, controlShell, useFieldControl } from "./field-control-model.js";

export type DsInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "size"> & {
  size?: "md" | "lg";
};

export const Input = forwardRef<HTMLInputElement, DsInputProps>(
  function Input({ className, size = "md", ...props }, ref) {
    const field = useFieldControl();
    return (
      <HeroInput
        ref={ref}
        {...field}
        {...props}
        variant="secondary"
        className={cn(
          controlShell,
          "ds-control-input px-[var(--ds-space-base)]",
          INPUT_HEIGHT[size],
          dsText.ui,
          className,
        )}
      />
    );
  },
);

export type UnitFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, "aria-describedby" | "size"> & {
  unit: string;
  "aria-describedby"?: string;
  bodyWidth?: "compact" | "stretch";
};

export const UnitField = forwardRef<HTMLInputElement, UnitFieldProps>(function UnitField(
  { unit, bodyWidth = "compact", className, id, "aria-describedby": describedBy, ...props },
  ref,
) {
  const field = useFieldControl();
  const unitId = useId();
  const mergedDescription = [field["aria-describedby"], describedBy, unitId].filter(Boolean).join(" ");
  return (
    <div className="ds-unit-field" data-body-width={bodyWidth}>
      <Input
        ref={ref}
        {...props}
        id={field.id ?? id}
        aria-describedby={mergedDescription}
        className={cn("ds-unit-input", className)}
      />
      <span id={unitId} className="ds-unit-label">{unit}</span>
    </div>
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, rows = 4, ...props }, ref) {
    const field = useFieldControl();
    return (
      <HeroTextArea
        ref={ref}
        rows={rows}
        {...field}
        {...props}
        variant="secondary"
        className={cn(controlShell, "resize-y p-[var(--ds-space-base)]", dsText.body, className)}
      />
    );
  },
);

function bindClearKey(button: HTMLButtonElement | null) {
  if (!button) return;
  const activate = (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) button.click();
  };
  button.addEventListener("keydown", activate);
  return () => button.removeEventListener("keydown", activate);
}

export const SearchInput = forwardRef<
  HTMLInputElement,
  InputHTMLAttributes<HTMLInputElement> & { onClear?: () => void; shortcut?: ReactNode; trailing?: ReactNode }
>(function SearchInput({ className, onClear, shortcut, trailing, value, defaultValue, disabled, readOnly, ...props }, ref) {
  const field = useFieldControl();
  return (
    <HeroSearchField className={cn("ds-search-field", className)} aria-label={props["aria-label"]}
      value={value === undefined ? undefined : String(value)} defaultValue={defaultValue === undefined ? undefined : String(defaultValue)}
      isDisabled={disabled ?? field.disabled} isReadOnly={readOnly} isInvalid={field["aria-invalid"] || props["aria-invalid"] === true} onClear={onClear}>
      <HeroSearchField.Group>
      <HeroSearchField.SearchIcon />
      <HeroSearchField.Input
        ref={ref}
        {...field}
        {...props}
      />
      {trailing ?? <HeroSearchField.ClearButton ref={bindClearKey} aria-label="Clear search" excludeFromTabOrder={false} className="ds-search-clear"><X aria-hidden /></HeroSearchField.ClearButton>}
      {!value && shortcut && <span className="ds-search-shortcut">{shortcut}</span>}
      </HeroSearchField.Group>
    </HeroSearchField>
  );
});
