import type { ReactNode } from "react";
import { CheckCircle2, CircleAlert, Info } from "lucide-react";
import { NoticeLine, type NoticeForm } from "./failure-notice.js";

const BANNER_ICON = { info: Info, success: CheckCircle2, warning: CircleAlert } as const;

export function Banner({ tone = "info", title, children, more, icon, action, form = "centered", className }: {
  tone?: keyof typeof BANNER_ICON;
  title: ReactNode;
  children?: ReactNode;
  more?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  form?: NoticeForm;
  className?: string;
}) {
  const Icon = BANNER_ICON[tone];
  const sentence = children && typeof title === "string" && !/[.!?…]$/u.test(title) ? `${title}.` : title;
  return <NoticeLine form={form} live="status" icon={icon ?? <Icon className="text-ui-muted" />} title={sentence} detail={children} more={more} action={action} className={className} />;
}
