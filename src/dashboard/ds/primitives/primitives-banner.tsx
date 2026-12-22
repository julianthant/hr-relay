import { Alert as HeroAlert } from "@heroui/react";
import type { ReactNode } from "react";
import { CircleAlert, Info, ShieldAlert, TriangleAlert, CheckCircle2 } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsIcon, dsRadius, dsText } from "../theme/tokens.js";
import { MetaLine } from "./primitives-list.js";

const BANNER_TONE = {
  info: {
    shell: "border-[color:var(--ds-info-border)] bg-[var(--ds-info-bg)]",
    icon: "text-[color:var(--ds-info-fg)]",
    Icon: Info,
    live: "status" as const,
  },
  success: {
    shell: "border-[color:var(--ds-success-border)] bg-[var(--ds-success-bg)]",
    icon: "text-[color:var(--ds-success-fg)]",
    Icon: CheckCircle2,
    live: "status" as const,
  },
  warning: {
    shell:
      "border-[color:var(--ds-status-waiting-border)] bg-[var(--ds-status-waiting-bg)]",
    icon: "text-[color:var(--ds-status-waiting-fg)]",
    Icon: CircleAlert,
    live: "status" as const,
  },
  danger: {
    shell: "border-[color:var(--ds-danger-border)] bg-[var(--ds-danger-quiet)]",
    icon: "text-[color:var(--ds-danger)]",
    Icon: TriangleAlert,
    live: "alert" as const,
  },
};

type DsBannerTone = keyof typeof BANNER_TONE;
type DsBannerShape = "card" | "band";

export function Banner({
  tone = "info",
  shape = "card",
  title,
  children,
  icon,
  action,
  className,
  role,
}: {
  tone?: DsBannerTone;
  shape?: DsBannerShape;
  title: ReactNode;
  children?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
  role?: "presentation";
}) {
  const spec = BANNER_TONE[tone];
  const Icon = spec.Icon;
  return (
    <HeroAlert.Root
      role={role ?? spec.live}
      className={cn(
        "flex w-auto items-start gap-[var(--ds-space-base)] p-[var(--ds-space-cozy)] shadow-none",
        shape === "card" ? cn("border", dsRadius.md) : "rounded-none border-b",
        spec.shell,
        className,
      )}
    >
      <HeroAlert.Indicator className={cn("mt-px shrink-0 p-0", spec.icon)}>
        {icon ?? <Icon aria-hidden className={dsIcon.lg} />}
      </HeroAlert.Indicator>
      <HeroAlert.Content className="flex min-w-0 flex-1 flex-col items-stretch gap-[var(--ds-space-tight)]">
        <div className={cn(dsText.ui, "font-semibold text-[color:var(--ds-fg)]")}>{title}</div>
        {children && (
          <div className={cn(dsText.body, "text-[color:var(--ds-fg-secondary)]")}>{children}</div>
        )}
      </HeroAlert.Content>
      {action && <div className="shrink-0">{action}</div>}
    </HeroAlert.Root>
  );
}

export function Refusal({
  title,
  code,
  outcome,
  meta = [],
  action,
  className,
  children,
}: {
  title: ReactNode;
  code: string;
  outcome?: ReactNode;
  meta?: ReactNode[];
  action?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <Banner
      tone="danger"
      title={title}
      icon={<ShieldAlert aria-hidden className={dsIcon.lg} />}
      action={action}
      className={className}
    >
      <span className="flex flex-col gap-[var(--ds-space-tight)]">
        {children && <span>{children}</span>}
        <MetaLine items={[`code ${code}`, ...meta, outcome]} />
      </span>
    </Banner>
  );
}
