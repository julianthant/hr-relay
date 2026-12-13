import { Card as HeroCard } from "@heroui/react";
import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../../lib/class-names.js";
import { ShadcnCard, ShadcnCardContent, ShadcnCardFooter, ShadcnCardHeader } from "./shadcn-card.js";
import { dsMotion, dsRadius, dsText } from "../theme/tokens.js";

type PanelHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export function Panel(props:
  | (HTMLAttributes<HTMLElement> & { variant?: "default"; children: ReactNode })
  | (HTMLAttributes<HTMLDivElement> & {
    variant: "card";
    children?: ReactNode;
    interactive?: boolean;
    selected?: boolean;
    tone?: "default" | "attention" | "danger";
  })
) {
  if (props.variant === "card") {
    const { variant: _variant, interactive, selected, tone = "default", className, children, ...attrs } = props;
    return (
      <HeroCard
        className={cn(
          "relative flex min-w-0 flex-col gap-0 border bg-[var(--ds-surface-1)] p-0 shadow-none",
          dsRadius.lg,
          dsMotion.base,
          "border-[color:var(--ds-border)]",
          tone === "attention" &&
            "border-l-[length:var(--ds-border-w-rail)] border-l-[color:var(--ds-status-waiting-mark)]",
          tone === "danger" &&
            "border-l-[length:var(--ds-border-w-rail)] border-l-[color:var(--ds-status-failed-fg)]",
          interactive && cn("cursor-pointer hover:border-[color:var(--ds-border-strong)] hover:bg-[var(--ds-surface-2)]"),
          selected && "border-[color:var(--ds-border-loud)] bg-[var(--ds-surface-selected)]",
          className,
        )}
        {...attrs}
      >
        {children}
      </HeroCard>
    );
  }

  const { variant: _variant, className, children, ...attrs } = props;
  return (
    <ShadcnCard asChild
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden border",
        "border-[color:var(--ds-border)] bg-[var(--ds-surface-1)]",
        dsRadius.lg,
        className,
      )}
      {...attrs}
    >
      <section>{children}</section>
    </ShadcnCard>
  );
}

export function PanelHeader(props:
  | {
    variant?: "default";
    title: ReactNode;
    headingLevel?: PanelHeadingLevel;
    subtitle?: ReactNode;
    icon?: ReactNode;
    meta?: ReactNode;
    actions?: ReactNode;
    className?: string;
  }
  | { variant: "card"; className?: string; children: ReactNode }
) {
  if (props.variant === "card") {
    const { className, children } = props;
    return (
      <HeroCard.Header className={cn("flex flex-row items-center gap-[var(--ds-space-base)] px-[var(--ds-space-cozy)] pt-[var(--ds-space-base)]", className)}>
        {children}
      </HeroCard.Header>
    );
  }

  const { title, headingLevel, subtitle, icon, meta, actions, className } = props;
  const Title = headingLevel === undefined ? "span" : (`h${headingLevel}` as const);

  return (
    <ShadcnCardHeader asChild
      className={cn(
        "flex shrink-0 items-center gap-[var(--ds-space-base)] border-b px-[var(--ds-space-cozy)]",
        "min-h-[var(--ds-h-bar)] border-[color:var(--ds-border)]",
        subtitle && "py-[var(--ds-space-base)]",
        className,
      )}
    >
      <header>
      {icon && <span className="shrink-0 text-[color:var(--ds-fg-muted)]">{icon}</span>}
      <span className={cn("flex min-w-0 flex-col", subtitle && "gap-[var(--ds-space-hair)]")}>
        <Title className={cn(subtitle ? dsText.section : dsText.title, dsText.flush, "truncate font-semibold text-[color:var(--ds-fg)]")}>
          {title}
        </Title>
        {subtitle && (
          <span className={cn(dsText.meta, "truncate text-[color:var(--ds-fg-muted)]")}>
            {subtitle}
          </span>
        )}
      </span>
      {meta && (
        <span className={cn(dsText.meta, "ml-auto shrink-0 text-[color:var(--ds-fg-muted)]")}>
          {meta}
        </span>
      )}
      {actions && (
        <span className={cn("flex shrink-0 items-center gap-[var(--ds-space-tight)]", !meta && "ml-auto")}>
          {actions}
        </span>
      )}
      </header>
    </ShadcnCardHeader>
  );
}

export function PanelToolbar({
  label,
  variant = "default",
  className,
  children,
}: {
  label: string;
  variant?: "default" | "body";
  className?: string;
  children: ReactNode;
}) {
  return (
    <ShadcnCardContent asChild
      role="group"
      aria-label={label}
      className={cn(
        variant === "body"
          ? "ds-body-toolbar flex min-w-0 items-center gap-[var(--ds-space-snug)] overflow-x-auto rounded-[var(--ds-radius-md)] border border-[color:var(--ds-border)] bg-[var(--ds-surface-1)]"
          : "flex shrink-0 items-center gap-[var(--ds-space-tight)] overflow-x-auto border-b px-[var(--ds-space-base)] min-h-[var(--ds-h-bar)] border-[color:var(--ds-border-subtle)]",
        className,
      )}
    >
      <div>{children}</div>
    </ShadcnCardContent>
  );
}

export function PanelBody({ variant, grow, className, children }: {
  className?: string;
  children: ReactNode;
} & (
  | { variant?: "default"; grow?: never }
  | { variant: "card"; grow?: boolean }
)) {
  if (variant === "card") {
    return (
      <HeroCard.Content className={cn("block min-w-0 flex-none gap-0 px-[var(--ds-space-cozy)] py-[var(--ds-space-base)]", grow && "grow", className)}>
        {children}
      </HeroCard.Content>
    );
  }

  return <ShadcnCardContent className={cn("min-h-0 flex-1 overflow-y-auto", className)}>{children}</ShadcnCardContent>;
}

export function PanelBase({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("mt-auto flex min-w-0 flex-col", className)}>{children}</div>;
}

export function PanelFooter({ variant, className, children }: {
  variant?: "default" | "card";
  className?: string;
  children: ReactNode;
}) {
  if (variant === "card") {
    return (
      <HeroCard.Footer
        className={cn(
          "flex items-center gap-[var(--ds-space-tight)] border-t px-[var(--ds-space-cozy)] py-[var(--ds-space-snug)]",
          "border-[color:var(--ds-border-subtle)]",
          className,
        )}
      >
        {children}
      </HeroCard.Footer>
    );
  }

  return (
    <ShadcnCardFooter asChild
      className={cn(
        "flex shrink-0 items-center gap-[var(--ds-space-base)] border-t px-[var(--ds-space-cozy)] py-[var(--ds-space-base)]",
        "border-[color:var(--ds-border-subtle)] bg-[var(--ds-recess-bg)]",
        className,
      )}
    >
      <footer>{children}</footer>
    </ShadcnCardFooter>
  );
}
