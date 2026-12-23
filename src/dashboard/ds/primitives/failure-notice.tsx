import { TriangleAlert, X } from "lucide-react";
import type { ReactNode, Ref, MouseEventHandler } from "react";
import { cn } from "../../lib/class-names.js";
import { Button, IconButton } from "./primitives-core.js";
import { buttonVariants } from "./primitives-button-variants.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./shadcn-collapsible.js";

export function NoticeLine({ live, icon, title, fullTitle, detail, more, action, className }: {
  live: "alert" | "status";
  icon: ReactNode;
  title: ReactNode;
  fullTitle?: string;
  detail?: ReactNode;
  more?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return <Collapsible role={live} data-notice="" className={cn("min-w-0 text-[13px] leading-5 text-ui-primary", className)}>
    <div className="flex items-start gap-2">
      <span aria-hidden className="flex h-6 shrink-0 items-center [&>svg]:size-3.5">{icon}</span>
      <div className="min-w-0 flex-1 py-0.5 [overflow-wrap:anywhere]">
        <span title={fullTitle}>{title}</span>
        {detail && <>{" "}<span className="text-ui-secondary">{detail}</span></>}
      </div>
      {more && <CollapsibleTrigger className={cn(buttonVariants({ variant: "link", size: "sm" }))}>Details</CollapsibleTrigger>}
      {action}
    </div>
    {more && <CollapsibleContent className="pt-1 pl-[22px]">{more}</CollapsibleContent>}
  </Collapsible>;
}

export function FailureNotice({ sentence, whole, detail, action, onDismiss, className }: {
  sentence: string;
  whole?: boolean;
  detail?: string;
  action?: { label: string; onClick: MouseEventHandler<HTMLButtonElement>; icon?: ReactNode; disabled?: boolean; ref?: Ref<HTMLButtonElement> };
  onDismiss?: () => void;
  className?: string;
}) {
  return <NoticeLine live="alert" className={className} icon={<TriangleAlert className="text-ui-muted" />}
    title={whole ? sentence : sentence.split(/(?<=[.!?])\s/u)[0] ?? sentence} fullTitle={whole ? undefined : sentence} detail={detail}
    action={<>
      {action && <Button ref={action.ref} size="sm" variant="link" icon={action.icon} disabled={action.disabled} onClick={action.onClick}>{action.label}</Button>}
      {onDismiss && <IconButton variant="ghost" size="sm" label="Dismiss" icon={<X aria-hidden width={14} height={14} />} onClick={onDismiss} />}
    </>} />;
}
