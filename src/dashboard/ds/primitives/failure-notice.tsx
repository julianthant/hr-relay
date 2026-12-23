import { TriangleAlert, X } from "lucide-react";
import type { ReactNode, Ref, MouseEventHandler } from "react";
import { cn } from "../../lib/class-names.js";
import { Button, IconButton } from "./primitives-core.js";

function withoutButtonStep(sentence: string, label: string): string {
  const step = [` ${label}.`, ...(/^(?:Retry|Reload|Refresh|Check again)\b/u.test(label) ? [" Try again."] : [])].find(repeat => sentence.endsWith(repeat));
  return step === undefined ? sentence : sentence.slice(0, -step.length);
}

export function FailureNotice({ sentence, detail, action, onDismiss, className }: {
  sentence: string;
  detail?: string;
  action?: { label: string; onClick: MouseEventHandler<HTMLButtonElement>; icon?: ReactNode; disabled?: boolean; ref?: Ref<HTMLButtonElement> };
  onDismiss?: () => void;
  className?: string;
}) {
  return <div role="alert" className={cn("flex items-center gap-2.5 rounded-[10px] border border-ui-stroke bg-ui-panel px-3 py-2 text-[12px] leading-[18px] text-ui-secondary", className)}>
    <TriangleAlert aria-hidden width={14} height={14} className="shrink-0 text-ui-muted" />
    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <span className="block">{action ? withoutButtonStep(sentence, action.label) : sentence}</span>
      {detail !== undefined && <span className="block">{detail}</span>}
    </span>
    {action && <Button ref={action.ref} size="sm" variant="secondary" icon={action.icon} disabled={action.disabled} onClick={action.onClick} className="shrink-0">{action.label}</Button>}
    {onDismiss && <IconButton variant="ghost" size="sm" label="Dismiss" icon={<X aria-hidden width={14} height={14} />} onClick={onDismiss} className="shrink-0" />}
  </div>;
}
