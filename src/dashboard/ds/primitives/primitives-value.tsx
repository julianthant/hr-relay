import { Input as HeroInput } from "@heroui/react";
import { useRef, type ReactNode } from "react";
import { Lock, Pencil } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsFocus, dsIcon, dsMotion, dsText } from "../theme/tokens.js";
import { useFieldControl } from "./field-control-model.js";
import { middleTruncatePath } from "./path-truncation.js";
import { IconButton, Tooltip } from "./primitives-core.js";

export function PathControl({ value, label, onChange, disabled = false, busy = false }: {
  value: string; label: string; onChange: () => void; disabled?: boolean; busy?: boolean;
}) {
  const field = useFieldControl();
  return <div className="ds-path-control">
    <span className="ds-path-value"><span className="ds-path-text">{middleTruncatePath(value)}</span></span>
    <IconButton id={field.id} aria-describedby={field["aria-describedby"]} aria-invalid={field["aria-invalid"]}
      label={`Change ${label}`} size="sm" variant="ghost" onClick={onChange} icon={<Pencil aria-hidden className={dsIcon.sm} />}
      disabled={disabled || field.disabled || busy} loading={busy} />
  </div>;
}

export function ValueField({
  id,
  ariaLabel,
  value,
  onChange,
  dirty = false,
  className,
}: {
  id?: string;
  ariaLabel?: string;
  value: string;
  onChange: (next: string) => void;
  dirty?: boolean;
  className?: string;
}) {
  const selectOnRelease = useRef(false);
  return (
    <span className={cn("relative flex min-w-0 items-center", className)}>
      <HeroInput
        id={id}
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onMouseDown={(e) => {
          selectOnRelease.current = e.currentTarget !== document.activeElement;
        }}
        onFocus={(e) => e.currentTarget.select()}
        onMouseUp={(e) => {
          if (!selectOnRelease.current) return;
          selectOnRelease.current = false;
          e.preventDefault();
        }}
        className={cn(
          "ds-value-field-input w-full min-w-0 border pl-[var(--ds-space-snug)] pr-[calc(var(--ds-space-loose)+var(--ds-space-tight))]",
          "h-[var(--ds-h-sm)] rounded-[var(--ds-radius-md)]",
          dsText.body,
          dsText.nums,
          dsFocus,
          dsMotion.fast,
          "text-[color:var(--ds-fg)]",
          dirty
            ? "border-[color:var(--ds-status-waiting-border)] bg-[var(--ds-status-waiting-bg)]"
            : cn(
                "border-[color:var(--ds-control-border)] bg-[var(--ds-surface-2)]",
                "hover:border-[color:var(--ds-border-loud)] focus:border-[color:var(--ds-border-loud)]",
              ),
        )}
      />
      <Pencil
        aria-hidden
        className={cn(dsIcon.sm, "pointer-events-none absolute right-[var(--ds-space-tight)] text-[color:var(--ds-fg-muted)]")}
      />
    </span>
  );
}

export function LockedValue({
  value,
  reason,
  tone = "default",
  className,
}: {
  value: ReactNode;
  reason?: string;
  tone?: "default" | "warning";
  className?: string;
}) {
  const locked = (
    <span {...(reason === undefined ? {} : { tabIndex: 0, role: "group", "aria-label": reason })}
      className={cn("flex min-w-0 items-start gap-[var(--ds-space-tight)]", className)}>
      <Lock aria-hidden className={cn(dsIcon.sm, "mt-[var(--ds-space-hair)] shrink-0 text-[color:var(--ds-fg-muted)]")} />
      <span
        className={cn(
          dsText.body,
          dsText.nums,
          "ds-locked-value-text min-w-0 flex-1 break-words",
          tone === "warning" ? "text-[color:var(--ds-status-waiting-fg)]" : "text-[color:var(--ds-fg)]",
        )}
      >
        {value}
      </span>
    </span>
  );
  return reason === undefined ? locked : <Tooltip content={reason} variant="wrap">{locked}</Tooltip>;
}
