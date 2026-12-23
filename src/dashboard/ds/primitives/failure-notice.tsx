import { TriangleAlert, X } from "lucide-react";
import type { ReactNode, Ref, MouseEventHandler } from "react";
import { cn } from "../../lib/class-names.js";
import { Button, IconButton } from "./primitives-core.js";
import { buttonVariants } from "./primitives-button-variants.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./shadcn-collapsible.js";

export function NoticeLine({ live, icon, title, detail, more, action, className }: {
  live: "alert" | "status";
  icon: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  more?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return <Collapsible role={live} data-notice="" className={cn("min-w-0 text-[13px] leading-5 text-ui-primary", className)}>
    <div className="flex items-start gap-2">
      <div aria-hidden className="flex h-6 shrink-0 items-center [&>svg]:size-3.5">{icon}</div>
      <div className="min-w-0 flex-1 py-0.5 [overflow-wrap:anywhere]">
        <span>{title}</span>
        {detail && <>{" "}<span className="text-ui-secondary">{detail}</span></>}
      </div>
      {more && <CollapsibleTrigger className={cn(buttonVariants({ variant: "link", size: "sm" }))}>Details</CollapsibleTrigger>}
      {action}
    </div>
    {more && <CollapsibleContent className="pt-1 pl-[22px]">{more}</CollapsibleContent>}
  </Collapsible>;
}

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
  return <NoticeLine live="alert" className={className} icon={<TriangleAlert className="text-ui-muted" />}
    title={action ? withoutButtonStep(sentence, action.label) : sentence} detail={detail}
    action={<>
      {action && <Button ref={action.ref} size="sm" variant="link" icon={action.icon} disabled={action.disabled} onClick={action.onClick}>{action.label}</Button>}
      {onDismiss && <IconButton variant="ghost" size="sm" label="Dismiss" title="" icon={<X aria-hidden width={14} height={14} />} onClick={onDismiss} />}
    </>} />;
}
