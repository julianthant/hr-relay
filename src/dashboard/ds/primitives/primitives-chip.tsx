import { type ReactNode } from "react";
import { Button as HeroButton, Chip as HeroChip } from "@heroui/react";
import { X } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { Tooltip } from "./primitives-core.js";
import { dsClip, dsFocus, dsMotion, dsRadius, dsText } from "../theme/tokens.js";

export interface DsChipProps {
  children: ReactNode;
  label?: string;
  icon?: ReactNode;
  tone?: "neutral" | "info" | "warning" | "danger";
  selected?: boolean;
  onSelect?: () => void;
  onRemove?: () => void;
  removeLabel?: string;
  title?: string;
  className?: string;
}

const CHIP_TONE: Record<NonNullable<DsChipProps["tone"]>, string> = {
  neutral: "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-recess-fg)]",
  info: "border-[color:var(--ds-info-border)] bg-[var(--ds-info-bg)] text-[color:var(--ds-info-fg)]",
  warning:
    "border-[color:var(--ds-status-waiting-border)] bg-[var(--ds-status-waiting-bg)] text-[color:var(--ds-status-waiting-fg)]",
  danger: "border-[color:var(--ds-danger-border)] bg-[var(--ds-danger-quiet)] text-[color:var(--ds-danger)]",
};

export function Chip({
  children,
  label,
  icon,
  tone = "neutral",
  selected,
  onSelect,
  onRemove,
  removeLabel = "Remove",
  title,
  className,
}: DsChipProps) {
  const interactive = Boolean(onSelect);
  const text = typeof children === "string" ? children : undefined;
  const body = (
    <>
      {icon}
      {label && (
        <span className="shrink-0 text-[color:var(--ds-fg-muted)]">{label}</span>
      )}
      <span className={cn(dsText.nums, dsClip.text)}>{children}</span>
    </>
  );
  const shell = cn(
    "inline-flex w-fit items-center border",
    dsClip.token,
    dsRadius.sm,
    dsText.meta,
    dsText.flush,
    "h-[var(--ds-h-xs)] gap-[var(--ds-space-tight)] px-[var(--ds-space-snug)] font-normal",
    CHIP_TONE[tone],
    selected && "bg-[var(--ds-surface-selected)] text-[color:var(--ds-fg)]",
    className,
  );

  if (interactive) {
    const button = (
      <HeroButton
        type="button"
        aria-pressed={selected ?? false}
        onClick={onSelect}
        variant="ghost"
        className={cn(
          shell,
          "min-h-6 cursor-pointer",
          dsFocus,
          dsMotion.fast,
          "hover:bg-[var(--ds-surface-3)]",
          "active:bg-[color-mix(in_srgb,var(--ds-fg)_14%,transparent)]",
        )}
      >
        {body}
      </HeroButton>
    );
    return <Tooltip content={title ?? text} whenCut={title === undefined}><span className="inline-flex min-w-0">{button}</span></Tooltip>;
  }

  return (
    <Tooltip content={title ?? text} whenCut={title === undefined}>
      <HeroChip className={shell}>
        {body}
        {onRemove && (
          <HeroButton
            type="button"
            aria-label={`${removeLabel} ${typeof children === "string" ? children : ""}`.trim()}
            onClick={onRemove}
            isIconOnly
            variant="ghost"
            className={cn(
              "-mr-0.5 inline-flex size-3.5 cursor-pointer items-center justify-center rounded-full",
              dsFocus,
              dsMotion.fast,
              "hover:bg-[var(--ds-surface-3)] hover:text-[color:var(--ds-fg)]",
            )}
          >
            <X aria-hidden className="size-2.5" />
          </HeroButton>
        )}
      </HeroChip>
    </Tooltip>
  );
}
