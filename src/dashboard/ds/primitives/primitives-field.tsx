import { useId, type HTMLAttributes, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsIcon, dsText } from "../theme/tokens.js";
import { FieldContext } from "./field-control-model.js";

function FieldHeader({ label, inputId, required, hint }: {
  label: ReactNode;
  inputId: string;
  required?: boolean;
  hint?: ReactNode;
}) {
  return (
    <div className="flex items-baseline gap-[var(--ds-space-base)]">
      <label
        htmlFor={inputId}
        className={cn(
          "ds-field-label",
          dsText.meta,
          "font-medium text-[color:var(--ds-fg-secondary)]",
        )}
      >
        {label}
        {required && (
          <span aria-hidden className="ml-0.5 text-[color:var(--ds-danger)]">
            *
          </span>
        )}
        {required && <span className="sr-only"> (required)</span>}
      </label>
      {hint && (
        <span className={cn(dsText.meta, "ml-auto text-[color:var(--ds-fg-faint)]")}>
          {hint}
        </span>
      )}
    </div>
  );
}

function FieldMessage({ error, description, errorId, descriptionId }: {
  error?: string | null;
  description?: ReactNode;
  errorId?: string;
  descriptionId?: string;
}) {
  if (error) {
    return (
      <p
        id={errorId}
        role="alert"
        className={cn(
          "ds-field-error",
          dsText.meta,
          "flex items-center gap-[var(--ds-space-tight)] text-[color:var(--ds-danger)]",
        )}
      >
        <TriangleAlert aria-hidden className={dsIcon.sm} />
        {error}
      </p>
    );
  }
  if (!description) return null;
  return (
    <p
      id={descriptionId}
      className={cn("ds-field-description", dsText.meta, "text-[color:var(--ds-fg-muted)]")}
    >
      {description}
    </p>
  );
}

export function Field({
  label,
  description,
  error,
  required,
  hint,
  disabled,
  className,
  orientation = "vertical",
  controlWidth = "standard",
  children,
  ...props
}: {
  label: ReactNode;
  description?: ReactNode;
  error?: string | null;
  required?: boolean;
  hint?: ReactNode;
  disabled?: boolean;
  className?: string;
  orientation?: "vertical" | "horizontal";
  controlWidth?: "standard" | "medium" | "wide";
  children: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "children">) {
  const base = useId();
  const inputId = `${base}-control`;
  const descriptionId = description ? `${base}-description` : undefined;
  const errorId = error ? `${base}-error` : undefined;

  const fieldHeader = <FieldHeader label={label} inputId={inputId} required={required} hint={hint} />;
  const fieldMessage = (
    <FieldMessage error={error} description={description} errorId={errorId} descriptionId={descriptionId} />
  );

  return (
    <FieldContext.Provider
      value={{ inputId, descriptionId, errorId, invalid: Boolean(error), disabled }}
    >
      {orientation === "horizontal" ? (
        <div
          {...props}
          data-control-width={controlWidth}
          className={cn("ds-body-row ds-field-layout-horizontal min-w-0", className)}
        >
          <div className="ds-field-copy">
            {fieldHeader}
            {fieldMessage}
          </div>
          <div className="ds-field-control-slot">{children}</div>
        </div>
      ) : (
        <div {...props} className={cn("flex min-w-0 flex-col gap-[var(--ds-space-tight)]", className)}>
          {fieldHeader}
          {children}
          {fieldMessage}
        </div>
      )}
    </FieldContext.Provider>
  );
}
