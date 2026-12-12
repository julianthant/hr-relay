import { forwardRef, useEffect, useState, type InputHTMLAttributes } from "react";
import { Eye, EyeOff, Trash2 } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsIcon } from "../theme/tokens.js";
import { INPUT_HEIGHT, useFieldControl } from "./field-control-model.js";
import { IconButton } from "./primitives-core.js";
import { Input } from "./primitives-text-input.js";

export type SecretFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size"> & {
  size?: "md" | "lg";
  label: string;
  identity?: string;
  onRemove?: () => void;
  removeLabel?: string;
};

export const SecretField = forwardRef<HTMLInputElement, SecretFieldProps>(function SecretField(
  { label, identity: explicitIdentity, onRemove, removeLabel, onChange, size = "md", className, "aria-describedby": describedBy, ...props },
  ref,
) {
  const field = useFieldControl();
  const [revealedFor, setRevealedFor] = useState<{ identity: string; value: string } | null>(null);
  const identity = explicitIdentity ?? field.id ?? props.id ?? props.name ?? label;
  const controlled = props.value !== undefined;
  const currentValue = String(props.value ?? "");
  const effectiveDisabled = props.disabled === true || field.disabled === true;
  const visible = revealedFor?.identity === identity && (!controlled || revealedFor.value === currentValue);
  useEffect(() => {
    setRevealedFor((current) => current && (
      current.identity !== identity || (controlled && current.value !== currentValue)
    ) ? null : current);
  }, [identity, controlled, currentValue]);
  const handleChange: NonNullable<InputHTMLAttributes<HTMLInputElement>["onChange"]> = (event) => {
    if (visible) setRevealedFor({ identity, value: event.currentTarget.value });
    onChange?.(event);
  };
  const mergedDescription = [field["aria-describedby"], describedBy].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cn("ds-secret-field", className)}>
      <div className={cn("ds-secret-input flex min-w-0 flex-1 items-center", INPUT_HEIGHT[size])}>
        <Input
          ref={ref}
          {...props}
          disabled={effectiveDisabled}
          onChange={handleChange}
          type={visible ? "text" : "password"}
          aria-label={field.id ? props["aria-label"] : props["aria-label"] ?? label}
          aria-describedby={mergedDescription}
          className="ds-secret-control h-full rounded-none border-0 bg-transparent px-0 shadow-none focus-visible:outline-none"
        />
        <IconButton
          type="button"
          label={`${visible ? "Hide" : "Show"} ${label}`}
          aria-pressed={visible}
          disabled={effectiveDisabled}
          onClick={() => setRevealedFor(visible ? null : { identity, value: currentValue })}
          variant="input"
          size="xs"
          icon={visible ? <EyeOff aria-hidden className={dsIcon.sm} /> : <Eye aria-hidden className={dsIcon.sm} />}
          className="ml-[var(--ds-space-tight)]"
        />
      </div>
      {onRemove && (
        <IconButton
          type="button"
          label={removeLabel ?? `Remove ${label}`}
          disabled={effectiveDisabled || props.readOnly}
          variant="danger-outline"
          size="sm"
          className="ds-secret-remove"
          icon={<Trash2 aria-hidden className={dsIcon.sm} />}
          onClick={onRemove}
        />
      )}
    </div>
  );
});
