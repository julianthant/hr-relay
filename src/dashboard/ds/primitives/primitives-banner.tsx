import type { ReactNode } from "react";
import { CircleAlert, Info, ShieldAlert, TriangleAlert, CheckCircle2 } from "lucide-react";
import { NoticeLine } from "./failure-notice.js";
import { MetaLine } from "./primitives-list.js";

const BANNER_TONE = {
  info: { icon: "text-ui-muted", Icon: Info, live: "status" },
  success: { icon: "text-[color:var(--ds-success-fg)]", Icon: CheckCircle2, live: "status" },
  warning: { icon: "text-[color:var(--ds-status-waiting-fg)]", Icon: CircleAlert, live: "status" },
  danger: { icon: "text-[color:var(--ds-danger)]", Icon: TriangleAlert, live: "alert" },
} as const;

export function Banner({ tone = "info", title, children, more, icon, action, className }: {
  tone?: keyof typeof BANNER_TONE;
  title: ReactNode;
  children?: ReactNode;
  more?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const { Icon, icon: color, live } = BANNER_TONE[tone];
  const sentence = children && typeof title === "string" && !/[.!?…]$/u.test(title) ? `${title}.` : title;
  return <NoticeLine live={live} icon={icon ?? <Icon className={color} />} title={sentence} detail={children} more={more} action={action} className={className} />;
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
      icon={<ShieldAlert className="text-[color:var(--ds-danger)]" />}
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
