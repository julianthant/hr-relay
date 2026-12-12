import { createContext, useContext } from "react";
import { cn } from "../../lib/class-names.js";
import { dsFocus, dsMotion, dsRadius } from "../theme/tokens.js";

export interface FieldContextValue {
  inputId: string;
  descriptionId?: string;
  errorId?: string;
  invalid: boolean;
  disabled?: boolean;
}

export const FieldContext = createContext<FieldContextValue | null>(null);

export function useFieldControl(): {
  id?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  disabled?: boolean;
} {
  const ctx = useContext(FieldContext);
  if (!ctx) return {};
  const describedBy = [ctx.descriptionId, ctx.errorId].filter(Boolean).join(" ");
  return {
    id: ctx.inputId,
    "aria-describedby": describedBy || undefined,
    "aria-invalid": ctx.invalid || undefined,
    disabled: ctx.disabled,
  };
}

export const controlShell = cn(
  "w-full min-w-0 border bg-[var(--ds-surface-2)]",
  "border-[color:var(--ds-control-border)] text-[color:var(--ds-fg)]",
  "placeholder:text-[color:var(--ds-fg-faint)]",
  dsRadius.md,
  dsFocus,
  dsMotion.base,
  "hover:border-[color:var(--ds-border-loud)]",
  "aria-[invalid=true]:border-[color:var(--ds-danger)]",
  "disabled:cursor-not-allowed disabled:opacity-50",
);

export const INPUT_HEIGHT = { md: "h-[var(--ds-h-md)]", lg: "h-[var(--ds-h-lg)]" } as const;
