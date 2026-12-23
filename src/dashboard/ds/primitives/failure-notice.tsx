import { RotateCcw, TriangleAlert, X } from "lucide-react";
import type { ReactNode, Ref, MouseEventHandler } from "react";
import { cn } from "../../lib/class-names.js";
import { Button, IconButton } from "./primitives-core.js";
import { EmptyState } from "./primitives-list.js";
import { Tooltip, TooltipProvider } from "./primitives-popover.js";
import { dsIcon } from "../theme/tokens.js";
import { buttonVariants } from "./primitives-button-variants.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./shadcn-collapsible.js";

export type NoticeForm = "centered" | "row";

export function NoticeLine({ form = "centered", live, icon, title, detail, more, action, className }: {
  form?: NoticeForm;
  live: "alert" | "status";
  icon: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  more?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return <Collapsible role={live} data-notice="" className={cn("min-w-0 text-[13px] leading-5 text-ui-primary",
    form === "row" && "rounded-[var(--ds-row-radius)] border border-ui-stroke px-4 py-2", className)}>
    <div className={cn("flex items-start gap-2", form === "centered" && "justify-center")}>
      <div aria-hidden className="flex h-6 shrink-0 items-center [&>svg]:size-3.5">{icon}</div>
      <div className={cn("min-w-0 py-0.5 [overflow-wrap:anywhere]", form === "row" && "flex-1")}>
        <span>{title}</span>
        {detail && <>{" "}<span className="text-ui-secondary">{detail}</span></>}
      </div>
      {more && <CollapsibleTrigger className={cn(buttonVariants({ variant: "link", size: "sm" }))}>Details</CollapsibleTrigger>}
      {action}
    </div>
    {more && <CollapsibleContent className="pt-1">{more}</CollapsibleContent>}
  </Collapsible>;
}

function withoutButtonStep(sentence: string, label: string): string {
  const step = [` ${label}.`, ...(/^(?:Retry|Reload|Refresh|Check again)\b/u.test(label) ? [" Try again."] : [])].find(repeat => sentence.endsWith(repeat));
  return step === undefined ? sentence : sentence.slice(0, -step.length);
}

function withoutLoneStop(sentence: string): string {
  return /^[^.!?]+\.$/u.test(sentence) ? sentence.slice(0, -1) : sentence;
}

function failureTitle(sentence: string, detail: string | undefined, label: string | undefined): string {
  const words = label === undefined ? sentence : withoutButtonStep(sentence, label);
  return detail === undefined ? withoutLoneStop(words) : words;
}

type NoticeAction = { label: string; onClick: MouseEventHandler<HTMLButtonElement>; icon?: ReactNode; disabled?: boolean; ref?: Ref<HTMLButtonElement> };

function noticeButton({ label, icon, ...button }: NoticeAction, { empty, form }: { empty: boolean; form: NoticeForm | undefined }) {
  if (form !== "row" || label !== "Retry") return <Button size="sm" variant={empty ? "secondary" : "link"} icon={icon} {...button}>{label}</Button>;
  return <TooltipProvider delayDuration={200}><Tooltip content={label}>
    <IconButton variant="ghost" size="sm" label={label} title="" icon={<RotateCcw aria-hidden className={dsIcon.sm} />} {...button} />
  </Tooltip></TooltipProvider>;
}

export function FailureNotice({ sentence, detail, action, onDismiss, empty = false, form, className }: {
  sentence: string;
  detail?: string;
  action?: NoticeAction;
  onDismiss?: () => void;
  empty?: boolean;
  form?: NoticeForm;
  className?: string;
}) {
  const title = failureTitle(sentence, detail, action?.label);
  const button = action && noticeButton(action, { empty, form });
  if (empty) return <div role="alert" data-notice="" className={cn("grid h-full min-h-60 place-content-center", className)}>
    <EmptyState icon={<TriangleAlert aria-hidden />} title={title} description={detail} action={button} />
  </div>;
  return <NoticeLine live="alert" {...(form === undefined ? {} : { form })} className={className} icon={<TriangleAlert className="text-ui-muted" />}
    title={title} detail={detail}
    action={<>
      {button}
      {onDismiss && <IconButton variant="ghost" size="sm" label="Dismiss" icon={<X aria-hidden width={14} height={14} />} onClick={onDismiss} />}
    </>} />;
}
