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

type Revealed = { identity: string; value: string } | null;

const SHOWN = { type: "text", verb: "Hide", icon: <EyeOff aria-hidden className={dsIcon.sm} /> } as const;
const HIDDEN = { type: "password", verb: "Show", icon: <Eye aria-hidden className={dsIcon.sm} /> } as const;

function joinedDescription(first: string | undefined, second: string | undefined): string | undefined {
  return [first, second].filter(Boolean).join(" ") || undefined;
}

function useSecretReveal(identity: string, controlled: boolean, currentValue: string) {
  const [revealedFor, setRevealedFor] = useState<Revealed>(null);
  const visible = revealedFor?.identity === identity && (!controlled || revealedFor.value === currentValue);
  useEffect(() => {
    setRevealedFor((current) => current && (
      current.identity !== identity || (controlled && current.value !== currentValue)
    ) ? null : current);
  }, [identity, controlled, currentValue]);
  return {
    visible,
    track: (value: string) => { if (visible) setRevealedFor({ identity, value }); },
    toggle: () => setRevealedFor(visible ? null : { identity, value: currentValue }),
  };
}

export const SecretField = forwardRef<HTMLInputElement, SecretFieldProps>(function SecretField(
  { label, identity: explicitIdentity, onRemove, removeLabel, onChange, size = "md", className, "aria-describedby": describedBy, ...props },
  ref,
) {
  const field = useFieldControl();
  const identity = explicitIdentity ?? field.id ?? props.id ?? props.name ?? label;
  const reveal = useSecretReveal(identity, props.value !== undefined, String(props.value ?? ""));
  const shown = reveal.visible ? SHOWN : HIDDEN;
  const effectiveDisabled = props.disabled === true || field.disabled === true;
  const handleChange: NonNullable<InputHTMLAttributes<HTMLInputElement>["onChange"]> = (event) => {
    reveal.track(event.currentTarget.value);
    onChange?.(event);
  };
  return (
    <div className={cn("ds-secret-field", className)}>
      <div className={cn("ds-secret-input flex min-w-0 flex-1 items-center", INPUT_HEIGHT[size])}>
        <Input
          ref={ref}
          {...props}
          disabled={effectiveDisabled}
          onChange={handleChange}
          type={shown.type}
          aria-label={field.id ? props["aria-label"] : props["aria-label"] ?? label}
          aria-describedby={joinedDescription(field["aria-describedby"], describedBy)}
          className="ds-secret-control h-full rounded-none border-0 bg-transparent px-0 shadow-none focus-visible:outline-none"
        />
        <IconButton
          type="button"
          label={`${shown.verb} ${label}`}
          aria-pressed={reveal.visible}
          disabled={effectiveDisabled}
          onClick={reveal.toggle}
          variant="input"
          size="xs"
          icon={shown.icon}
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
