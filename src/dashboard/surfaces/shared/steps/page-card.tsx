import type { ReactNode } from "react";
import { Check, PanelsTopLeft } from "lucide-react";
import { Panel } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";

export function QuestionCard({ title, failed = false, context, children }: { title: string; failed?: boolean; context?: string; children: ReactNode }) {
  return <Panel variant="card" className="gap-3 p-4">
    <div className="flex flex-col gap-2">
      <h4 className={cn("m-0 text-heading", failed && "text-ui-danger")}>{title}</h4>
      {context && <p className="m-0 text-body text-ui-secondary">{context}</p>}
    </div>
    {children}
  </Panel>;
}

export function PageCard({ title, heading: Heading = "h4", mode, bare = false, className, children }: {
  title?: string; heading?: "h3" | "h4"; mode?: string; bare?: boolean; className?: string; children: ReactNode;
}) {
  return <Panel variant="card" className={cn("overflow-hidden", bare && "px-3", className)}>
    {title && <div className="flex min-h-11 items-center gap-2.5 border-b border-ui-stroke px-3 py-2.5">
      <Heading className="m-0 flex items-baseline gap-2.5 text-control font-medium"><PanelsTopLeft aria-hidden className="size-4 shrink-0 self-center text-ui-muted" />{title}</Heading>
      {mode !== undefined && <span className="ml-auto text-caption text-ui-muted">{mode}</span>}
    </div>}
    {children}
  </Panel>;
}

export function ResultLine({ label = "Read result", value }: { label?: string; value: string }) {
  return <div className="flex items-baseline justify-between gap-4 border-t border-ui-stroke px-3 py-3 text-body"><span className="inline-flex shrink-0 items-center gap-2.5 font-medium"><Check aria-hidden className="size-3.5 text-ui-muted" />{label}</span><strong className="min-w-0 text-right font-medium text-ui-primary text-balance">{value}</strong></div>;
}
