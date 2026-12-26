import type { MouseEvent, ReactNode } from "react";
import { IconButton } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";

type Tone = "destructive" | "warning" | "primary" | "muted";

const TONE_CLASS: Record<Tone, string> = {
  destructive: "text-muted-foreground hover:text-destructive hover:bg-destructive/10",
  warning: "text-warning bg-warning/15 border border-warning/45 hover:bg-warning/25 hover:border-warning/65",
  primary: "text-muted-foreground hover:text-primary hover:bg-[var(--ds-surface-3)]",
  muted: "text-muted-foreground hover:text-foreground hover:bg-[var(--ds-surface-3)]",
};

export function IconActionButton({
  tone,
  pending,
  icon,
  label,
  title,
  onClick,
  disabled,
}: {
  tone: Tone;
  pending?: boolean;
  icon: ReactNode;
  label: string;
  title?: string;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
}) {
  return (
    <IconButton
      label={label}
      icon={icon}
      title={title}
      onClick={onClick}
      disabled={disabled}
      loading={pending}
      size="sm"
      className={cn("border-0 p-0 disabled:opacity-60", TONE_CLASS[tone])}
    />
  );
}
