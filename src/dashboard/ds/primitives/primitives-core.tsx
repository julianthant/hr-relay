import {
  forwardRef,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ComponentProps,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { Button as HeroButton, Chip as HeroChip, Kbd as HeroKbd, Separator as HeroSeparator, Spinner as HeroSpinner } from "@heroui/react";
import { Root as RadixVisuallyHidden } from "@radix-ui/react-visually-hidden";
import { cva, type VariantProps } from "class-variance-authority";
import { Loader2, X } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { ShadcnButton } from "./shadcn-button.js";
import { ShadcnBadge } from "./shadcn-badge.js";
import { useSkeletonWait } from "./skeleton-wait-model.js";
import { dsClip, dsFocus, dsIcon, dsMotion, dsRadius, dsText } from "../theme/tokens.js";

/** Core interactive primitives.
 * Everything here is keyboard-reachable, carries the one focus ring, and reads */

/** Button */

/** Button variants, and the choice is semantic, not decorative
 * primary — the ONE affirmative action on a surface (Approve, Run, Save) */
const BUTTON_TEXT = "text-[13px]";
/** Press is one step darker than hover; nothing moves or scales. */
const PRESS = "active:bg-[color-mix(in_srgb,var(--ds-fg)_14%,transparent)]";
const SOFT = cn(
  "rounded-[8px] bg-[var(--ds-soft-bg)] text-[color:var(--ds-fg)] border-transparent",
  "hover:bg-[var(--ds-soft-bg-hover)]",
  PRESS,
);
const buttonVariants = cva(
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
        /** Soft: grey fill, no border. Most actions. */
        secondary: SOFT,
        muted: SOFT,
        /** Soft bordered: faint thin border, no fill. Pickers, dropdowns, a second action beside a soft one. */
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
        /** Soft red: a red-tinted fill with red text; never solid red. */
        danger: cn(
          "bg-[color-mix(in_srgb,var(--ds-danger)_14%,transparent)] text-[color:var(--ds-danger)] border-transparent",
          "hover:bg-[color-mix(in_srgb,var(--ds-danger)_22%,transparent)] active:bg-[color-mix(in_srgb,var(--ds-danger)_30%,transparent)]",
        ),
        dangerGhost: cn(
          "bg-transparent text-[color:var(--ds-danger)]",
          "border-[color:var(--ds-danger-border)]",
          "hover:bg-[var(--ds-danger-quiet)] active:bg-[color-mix(in_srgb,var(--ds-danger)_20%,transparent)]",
        ),
      },
      size: {
        // Every button label is 13px: md is 28px, lg is 32px, both with the 8px corner.
        sm: cn("h-[var(--ds-h-sm)] px-[var(--ds-space-snug)] gap-[var(--ds-space-tight)]", BUTTON_TEXT, dsText.flush),
        md: cn("h-[var(--ds-h-md)] rounded-[8px] px-[var(--ds-space-cozy)] gap-[var(--ds-space-snug)]", BUTTON_TEXT, dsText.flush),
        lg: cn("h-[var(--ds-h-lg)] rounded-[8px] px-[var(--ds-space-loose)] gap-[var(--ds-space-snug)]", BUTTON_TEXT, dsText.flush),
        /** A control in an ACTION BAR. The same box as `toolbarControl` — same
 * height token, same inset, same gap, same type — because the one */
        toolbar: cn(
          "h-[var(--ds-h-md)] rounded-[8px] px-[var(--ds-space-base)] gap-[var(--ds-space-snug)]",
          BUTTON_TEXT,
          dsText.flush,
        ),
      },
      block: { true: "w-full", false: "" },
    },
    defaultVariants: { variant: "secondary", size: "md", block: false },
  },
);

export type DsButtonVariant = NonNullable<
  VariantProps<typeof buttonVariants>["variant"]
>;

export interface DsButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "color">,
    VariantProps<typeof buttonVariants> {
  /** icon before the label — 14px, never a bare emoji */
  icon?: ReactNode;
  /** icon after the label (chevrons, external-link) */
  iconAfter?: ReactNode;
  /** Shows a spinner in place of `icon` and disables the button. The LABEL
 * stays put so the button never changes width mid-click. */
  loading?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, DsButtonProps>(
  function Button(
    { className, variant, size, block, icon, iconAfter, loading, children, disabled, value, onClick, "aria-busy": ariaBusy, ...props },
    ref,
  ) {
    const busy = loading || ariaBusy === true || ariaBusy === "true";
    return (
      <ShadcnButton
        ref={ref}
        data-variant={variant ?? "secondary"}
        type={props.type ?? "button"}
        aria-busy={busy ? "true" : undefined}
        disabled={disabled || loading}
        value={value === undefined ? undefined : String(value)}
        onClick={onClick}
        className={cn(buttonVariants({ variant, size, block }), className)}
        {...props}
      >
        {loading ? (
          <Loader2 aria-hidden className={cn(dsIcon.md, "animate-spin motion-reduce:animate-none")} />
        ) : (
          icon
        )}
        {children}
        {iconAfter}
      </ShadcnButton>
    );
  },
);

/** shadcn Button variant for dense surface controls whose layout is supplied by the caller. */
export const BareButton = ShadcnButton;

export interface DsButtonLinkProps
  extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "color">,
    VariantProps<typeof buttonVariants> {
  /** icon before the label — 14px, never a bare emoji */
  icon?: ReactNode;
  /** icon after the label (chevrons, external-link) */
  iconAfter?: ReactNode;
}

/** Button treatment with native link/navigation and download semantics. */
export const ButtonLink = forwardRef<HTMLAnchorElement, DsButtonLinkProps>(
  function ButtonLink(
    { className, variant, size, block, icon, iconAfter, children, ...props },
    ref,
  ) {
    return (
      <ShadcnButton asChild className={cn(buttonVariants({ variant, size, block }), className)}>
        <a ref={ref} {...props}>
          {icon}
          {children}
          {iconAfter}
        </a>
      </ShadcnButton>
    );
  },
);

/** IconButton */

const iconButtonVariants = cva(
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

export interface DsIconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children">,
    VariantProps<typeof iconButtonVariants> {
  /** REQUIRED. Becomes both the accessible name and the tooltip. */
  label: string;
  icon: ReactNode;
  loading?: boolean;
}

/** An icon-only control. `label` is required — there is no unlabelled button. */
export const IconButton = forwardRef<HTMLButtonElement, DsIconButtonProps>(
  function IconButton(
    { className, variant, size, label, icon, loading, disabled, title, ...props },
    ref,
  ) {
    return (
      <ShadcnButton
        ref={ref}
        type={props.type ?? "button"}
        aria-label={label}
        title={title ?? label}
        aria-busy={loading || undefined}
        disabled={disabled ?? loading}
        className={cn(iconButtonVariants({ variant, size }), className)}
        {...props}
      >
        {loading ? (
          <Loader2 aria-hidden className={cn(dsIcon.md, "animate-spin motion-reduce:animate-none")} />
        ) : (
          icon
        )}
      </ShadcnButton>
    );
  },
);

/** Badge / Count */

const badgeVariants = cva(
  cn(
        // `text-ellipsis` rides `dsClip.token` here rather than living on a child
    "inline-flex w-fit shrink-0 items-center border text-ellipsis",
    dsClip.token,
    dsRadius.sm,
    dsText.micro,
    dsText.flush,
    "h-[var(--ds-h-xs)] px-[var(--ds-space-snug)] gap-[var(--ds-space-tight)] font-medium",
  ),
  {
    variants: {
      tone: {
        // The recessed plane, the same one `Chip`'s neutral tone reads.
        neutral:
          "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-recess-fg)]",
        info: "bg-[var(--ds-info-bg)] border-[color:var(--ds-info-border)] text-[color:var(--ds-info-fg)]",
        success:
          "bg-[var(--ds-success-bg)] border-[color:var(--ds-success-border)] text-[color:var(--ds-success-fg)]",
        warning:
          "bg-[var(--ds-status-waiting-bg)] border-[color:var(--ds-status-waiting-border)] text-[color:var(--ds-status-waiting-fg)]",
        danger:
          "bg-[var(--ds-danger-quiet)] border-[color:var(--ds-danger-border)] text-[color:var(--ds-danger)]",
        /** the loudest badge — reserve it for "N need you" */
        attention:
          "bg-[var(--ds-status-waiting-solid-bg)] border-transparent text-[color:var(--ds-status-waiting-solid-fg)] font-semibold",
        /** A standing SYSTEM label that must stay legible but must never compete for attention —
 * an environment marker, a build tag. */
        infoOutline:
          "bg-transparent border-[color:var(--ds-info-border)] text-[color:var(--ds-info-fg)]",
      },
    },
    defaultVariants: { tone: "neutral" },
  },
);

export interface DsBadgeProps
  extends Omit<HTMLAttributes<HTMLSpanElement>, "color">,
    VariantProps<typeof badgeVariants> {}

/** A small labelled marker. For a bare number use `CountBadge`. */
export function Badge({ className, tone, children, ...props }: DsBadgeProps) {
  return <ShadcnBadge className={cn(badgeVariants({ tone }), className)} {...props}>{children}</ShadcnBadge>;
}

/** A numeric count. Always tabular so a ticking number does not reflow the row.
 * `zeroStyle="dim"` keeps the slot occupied (a count that disappears at 0 */
export function CountBadge({
  value,
  tone = "neutral",
  max = 999,
  zeroStyle = "dim",
  className,
  ...props
}: Omit<DsBadgeProps, "children"> & {
  value: number;
  max?: number;
  zeroStyle?: "dim" | "hide";
}) {
  if (value === 0 && zeroStyle === "hide") return null;
  return (
    <Badge
      tone={tone}
      className={cn(
        dsText.nums,
        "justify-center px-[var(--ds-space-tight)] tabular-nums",
        value === 0 && "opacity-40",
        className,
      )}
      {...props}
    >
      {value > max ? `${max}+` : value}
    </Badge>
  );
}



export interface DsChipProps {
  children: ReactNode;
  /** a dim prefix inside the chip ("EID", "file") */
  label?: string;
  icon?: ReactNode;
  tone?: "neutral" | "info" | "warning" | "danger";
  /** renders the chip as a toggle with `aria-pressed` */
  selected?: boolean;
  onSelect?: () => void;
  /** renders a remove affordance with its own accessible name */
  onRemove?: () => void;
  removeLabel?: string;
  /** Hover explanations are supplementary; essential facts must remain reachable without hover. */
  title?: string;
  className?: string;
}

/** Transparent borders reserve geometry so adding an edge cannot shift chip layout. */
const CHIP_TONE: Record<NonNullable<DsChipProps["tone"]>, string> = {
  neutral: "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-recess-fg)]",
  info: "border-[color:var(--ds-info-border)] bg-[var(--ds-info-bg)] text-[color:var(--ds-info-fg)]",
  warning:
    "border-[color:var(--ds-status-waiting-border)] bg-[var(--ds-status-waiting-bg)] text-[color:var(--ds-status-waiting-fg)]",
  danger: "border-[color:var(--ds-danger-border)] bg-[var(--ds-danger-quiet)] text-[color:var(--ds-danger)]",
};

/** Keep chips single-line; expose complete values and move nontruncatable facts to wrapping metadata. */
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
  // Clipping preserves the accessible text; hover reveals the sighted cut without replacing its name.
  const hoverText = title ?? text;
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
    return (
      <HeroButton
        type="button"
        aria-pressed={selected ?? false}
        onClick={onSelect}
        {...(hoverText === undefined ? {} : { title: hoverText } as ComponentProps<typeof HeroButton>)}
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
  }

  return (
    <HeroChip className={shell} title={hoverText}>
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
  );
}



/** A keyboard hint. Shortcuts are first-class in this product — show them. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <HeroKbd
      className={cn(
        // Keep keycaps outlined so they read as pressable keys rather than ordinary words.
        "inline-flex items-center justify-center border",
        "h-[var(--ds-h-xs)] min-w-[var(--ds-h-xs)] px-[var(--ds-space-tight)]",
        dsRadius.xs,
        dsText.micro,
        "border-[color:var(--ds-border)] bg-[var(--ds-surface-2)] font-mono text-[color:var(--ds-fg-muted)]",
        className,
      )}
    >
      {children}
    </HeroKbd>
  );
}

export function Spinner({ className, label = "Loading" }: { className?: string; label?: string }) {
  return (
    <HeroSpinner
      role="status"
      aria-hidden={false}
      aria-label={label}
      className={cn(dsIcon.md, "text-[color:var(--ds-fg-muted)]", className)}
    />
  );
}

/** A named spinner for a refresh over kept content; invisible until the read is slow. */
export function DelayedSpinner({ label = "Refreshing" }: { label?: string }) {
  const waiting = useSkeletonWait();
  return <span className={waiting ? "invisible" : undefined}><Spinner label={label} /></span>;
}

/** Match the incoming content’s dimensions so loading does not shift layout. Invisible until the read is slow. */
export function Skeleton({ className }: { className?: string }) {
  const waiting = useSkeletonWait();
  return (
    <span
      data-slot="skeleton"
      aria-hidden
      className={cn(
        "block animate-pulse motion-reduce:animate-none bg-[var(--ds-surface-3)]",
        waiting && "invisible",
        dsRadius.sm,
        "h-3 w-full",
        className,
      )}
    />
  );
}

export function Separator({
  orientation = "horizontal",
  className,
}: {
  orientation?: "horizontal" | "vertical";
  className?: string;
}) {
  return (
    <HeroSeparator
      orientation={orientation}
      className={cn(
        "block shrink-0 bg-[var(--ds-border)]",
        orientation === "horizontal" ? "h-px w-full" : "h-full w-px",
        className,
      )}
    />
  );
}

/** Text for screen readers only — the accessible name for an icon-only region. */
export function VisuallyHidden({ children }: { children: ReactNode }) {
  return <RadixVisuallyHidden>{children}</RadixVisuallyHidden>;
}
