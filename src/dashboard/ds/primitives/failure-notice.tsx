import { TriangleAlert, X } from "lucide-react";
import type { ReactNode, Ref, MouseEventHandler } from "react";
import { cn } from "../../lib/class-names.js";
import { Button, IconButton } from "./primitives-core.js";

export function FailureNotice({ sentence, whole, detail, action, onDismiss, className }: {
  sentence: string;
  whole?: boolean;
  detail?: string;
  action?: { label: string; onClick: MouseEventHandler<HTMLButtonElement>; icon?: ReactNode; disabled?: boolean; ref?: Ref<HTMLButtonElement> };
  onDismiss?: () => void;
  className?: string;
}) {
  const line = whole ? sentence : sentence.split(/(?<=[.!?])\s/u)[0] ?? sentence;
  return <div role="alert" className={cn("flex items-center gap-2.5 rounded-[10px] border border-ui-stroke bg-ui-panel px-3 py-2 text-[12px] leading-[18px] text-ui-secondary", className)}>
    <TriangleAlert aria-hidden width={14} height={14} className="shrink-0 text-ui-muted" />
    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <span className="block" title={whole ? undefined : sentence}>{line}</span>
      {detail !== undefined && <span className="block">{detail}</span>}
    </span>
    {action && <Button ref={action.ref} size="sm" variant="secondary" icon={action.icon} disabled={action.disabled} onClick={action.onClick} className="shrink-0">{action.label}</Button>}
    {onDismiss && <IconButton variant="ghost" size="sm" label="Dismiss" icon={<X aria-hidden width={14} height={14} />} onClick={onDismiss} className="shrink-0" />}
  </div>;
}
