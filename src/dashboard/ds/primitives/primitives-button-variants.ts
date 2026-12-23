import { cva } from "class-variance-authority";
import { cn } from "../../lib/class-names.js";
import { dsFocus, dsMotion, dsRadius, dsText } from "../theme/tokens.js";

const BUTTON_TEXT = "text-[13px]";
const PRESS = "active:bg-[color-mix(in_srgb,var(--ds-fg)_14%,transparent)]";
const SOFT = cn(
  "rounded-[8px] bg-[var(--ds-soft-bg)] text-[color:var(--ds-fg)] border-transparent",
  "hover:bg-[var(--ds-soft-bg-hover)]",
  PRESS,
);

export const buttonVariants = cva(
  cn(
    "inline-flex shrink-0 cursor-pointer select-none items-center justify-center border",
    "whitespace-nowrap font-normal",
    dsRadius.md,
    dsFocus,
    dsMotion.fast,
    "disabled:pointer-events-none disabled:opacity-45",
  ),
  {
    variants: {
      variant: {
        primary: cn(
          "bg-[var(--ds-accent)] text-[color:var(--ds-accent-fg)] border-transparent",
          "hover:bg-[var(--ds-accent-hover)] active:bg-[color-mix(in_srgb,var(--ds-accent)_82%,black)]",
        ),
        brand: cn(
          "bg-[var(--ds-brand-solid-bg)] text-[color:var(--ds-brand-solid-fg)] border-transparent",
          "hover:bg-[var(--ds-brand-solid-hover)] active:bg-[color-mix(in_srgb,var(--ds-brand-solid-bg)_82%,black)]",
        ),
        secondary: SOFT,
        muted: SOFT,
        outline: cn(
          "bg-transparent text-[color:var(--ds-fg)]",
          "border-[color:var(--ds-border)]",
          "hover:bg-[var(--ds-surface-3)]",
          PRESS,
        ),
        ghost: cn(
          "bg-transparent border-transparent text-[color:var(--ds-fg-muted)]",
          "hover:bg-[var(--ds-surface-3)] hover:text-[color:var(--ds-fg)]",
          PRESS,
        ),
        danger: cn(
          "bg-[color-mix(in_srgb,var(--ds-danger)_14%,transparent)] text-[color:var(--ds-danger)] border-transparent",
          "hover:bg-[color-mix(in_srgb,var(--ds-danger)_22%,transparent)] active:bg-[color-mix(in_srgb,var(--ds-danger)_30%,transparent)]",
        ),
        link: cn(
          "bg-transparent border-transparent text-ui-info underline-offset-2",
          "hover:underline",
        ),
        dangerGhost: cn(
          "bg-transparent text-[color:var(--ds-danger)]",
          "border-[color:var(--ds-danger-border)]",
          "hover:bg-[var(--ds-danger-quiet)] active:bg-[color-mix(in_srgb,var(--ds-danger)_20%,transparent)]",
        ),
      },
      size: {
        sm: cn("h-[var(--ds-h-sm)] px-[var(--ds-space-snug)] gap-[var(--ds-space-tight)]", BUTTON_TEXT, dsText.flush),
        md: cn("h-[var(--ds-h-md)] rounded-[8px] px-[var(--ds-space-cozy)] gap-[var(--ds-space-snug)]", BUTTON_TEXT, dsText.flush),
        lg: cn("h-[var(--ds-h-lg)] rounded-[8px] px-[var(--ds-space-loose)] gap-[var(--ds-space-snug)]", BUTTON_TEXT, dsText.flush),
        toolbar: cn(
          "h-[var(--ds-h-md)] rounded-[8px] px-[var(--ds-space-base)] gap-[var(--ds-space-snug)]",
          BUTTON_TEXT,
          dsText.flush,
        ),
      },
      block: { true: "w-full", false: "" },
    },
    compoundVariants: [{ variant: "link", className: "px-[var(--ds-space-tight)]" }],
    defaultVariants: { variant: "secondary", size: "md", block: false },
  },
);

export const iconButtonVariants = cva(
  cn(
    "inline-flex shrink-0 cursor-pointer items-center justify-center border",
    dsRadius.md,
    dsFocus,
    dsMotion.fast,
    "disabled:pointer-events-none disabled:opacity-45",
  ),
  {
    variants: {
      variant: {
        ghost: cn(
          "bg-transparent border-transparent text-[color:var(--ds-fg-muted)]",
          "hover:bg-[var(--ds-surface-3)] hover:text-[color:var(--ds-fg)]",
          PRESS,
        ),
        input: cn(
          "bg-transparent border-transparent text-[color:var(--ds-fg-muted)]",
          "hover:bg-[var(--ds-surface-3)] hover:text-[color:var(--ds-fg)]",
          PRESS,
        ),
        outline: cn(
          "bg-transparent text-[color:var(--ds-fg-secondary)]",
          "border-[color:var(--ds-border-strong)]",
          "hover:bg-[var(--ds-surface-3)] hover:text-[color:var(--ds-fg)]",
          PRESS,
        ),
        danger: cn(
          "bg-transparent border-transparent text-[color:var(--ds-fg-muted)]",
          "hover:bg-[var(--ds-danger-quiet)] hover:text-[color:var(--ds-danger)]",
          "active:bg-[color-mix(in_srgb,var(--ds-danger)_20%,transparent)]",
        ),
        "danger-outline": cn(
          "bg-transparent border-[color:var(--ds-border-strong)] text-[color:var(--ds-fg-secondary)]",
          "hover:bg-[var(--ds-danger-quiet)] hover:text-[color:var(--ds-danger)]",
          "active:bg-[color-mix(in_srgb,var(--ds-danger)_20%,transparent)]",
        ),
      },
      size: {
        xs: "size-6 rounded-[6px]",
        sm: "size-[var(--ds-h-sm)] rounded-[6px]",
        md: "size-[var(--ds-h-md)] rounded-[8px]",
      },
    },
    defaultVariants: { variant: "ghost", size: "md" },
  },
);
