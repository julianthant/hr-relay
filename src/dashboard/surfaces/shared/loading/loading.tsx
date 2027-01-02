import type { ReactNode, Ref } from "react";
import { Field, ResultRow, Skeleton } from "../../../ds/ui.js";
import { dsBorder, dsFocus, dsRadius, dsText } from "../../../ds/theme/tokens.js";
import { DASHBOARD_LOGS_REGION_ID } from "../../settings/settings-model.js";
import { useSkeletonWait } from "../../../ds/primitives/skeleton-wait-model.js";
import { cn } from "../../../lib/class-names.js";

export function LoadingRegion({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  const waiting = useSkeletonWait();
  return <div role="status" aria-label={label} aria-busy="true" data-loading-layout className={cn(className, waiting && "invisible")}>{children}</div>;
}

export function SkeletonText({ className }: { className?: string }) {
  return <span aria-hidden className={cn("flex h-[1lh] max-w-full items-center", className)}><Skeleton className="h-[.7em] w-full rounded-sm" /></span>;
}

export function SettingsRowsSkeleton({ rows = 3, wide = false, presentation = "field", copy, singleLine = [] }: { rows?: number; singleLine?: readonly number[]; wide?: boolean; presentation?: "field" | "result" | "disclosure"; copy?: readonly { label: string; description?: string }[] }) {
  return <>{Array.from({ length: rows }, (_, index) => {
    if (singleLine.includes(index)) return <div key={index} className="settings-compact-row"><ResultRow controlWidth={wide ? "wide" : "standard"} label={<SkeletonText className={index % 2 ? "w-36" : "w-44"} />} value={<SkeletonText className="w-20" />} /></div>;
    const label = copy?.[index]?.label ?? <SkeletonText className={index % 2 ? "w-36" : "w-44"} />;
    const description = copy?.[index]?.description ?? <SkeletonText className="w-60" />;
    if (presentation === "result") return <ResultRow key={index} controlWidth={wide ? "wide" : "standard"} label={label} description={description} value={<SkeletonText className="w-20" />} />;
    if (presentation === "disclosure") return <div key={index} className="ds-disclosure-body"><div className="ds-disclosure-trigger flex items-center justify-between gap-3"><div className="ds-disclosure-body-copy"><div className="ds-disclosure-body-title">{label}</div><div className="ds-disclosure-body-description">{description}</div></div><Skeleton className="size-3 shrink-0" /></div></div>;
    return <div key={index}><Field orientation="horizontal" controlWidth={wide ? "wide" : "standard"} label={label} description={description}>
      <Skeleton className="h-[var(--ds-h-body-control)] w-full rounded-[var(--ds-radius-body-control)]" />
    </Field></div>;
  })}</>;
}

function QueueBandSkeleton() {
  return <SkeletonText className={cn(dsText.meta, "mx-[var(--ds-space-loose)] mb-[var(--ds-space-tight)] mt-[var(--ds-space-section)] w-20 flex-none")} />;
}

function QueueRowSkeleton({ subline }: { subline: boolean }) {
  return <div className={cn("mx-[var(--ds-space-cozy)] mb-[var(--ds-space-base)] border", dsRadius.lg, dsBorder.base)}>
    <div className="flex flex-col gap-[var(--ds-space-tight)] px-[var(--ds-space-cozy)] py-2.5">
      <div className="flex min-h-5 items-center gap-[var(--ds-space-base)]">
        <Skeleton className="size-3.5 rounded-full" />
        <SkeletonText className={cn(dsText.title, "w-1/2 flex-none")} />
        <SkeletonText className={cn(dsText.meta, "ml-auto w-12 flex-none")} />
      </div>
      {subline && <SkeletonText className={cn(dsText.meta, "ml-6 w-3/5")} />}
    </div>
  </div>;
}

export function QueueSkeleton() {
  return <section aria-label="Queue" className="flex min-h-0 flex-col overflow-hidden">
    <LoadingRegion label="Loading queue" className="min-h-0 flex-1 overflow-hidden pb-3">
      <QueueBandSkeleton /><QueueRowSkeleton subline /><QueueRowSkeleton subline />
      <QueueBandSkeleton /><QueueRowSkeleton subline /><QueueRowSkeleton subline={false} />
    </LoadingRegion>
  </section>;
}

export function LogFeedPadding({ children }: { children: ReactNode }) {
  return <div className="min-w-0 flex-1 overflow-hidden px-4 pb-6 pt-5">{children}</div>;
}

export function LogTimelineSkeleton({ stepCount = 4 }: { stepCount?: number }) {
  return <div aria-hidden className="shrink-0 border-b border-ui-stroke px-4 py-2">
    <div className="log-strip">
      {Array.from({ length: stepCount }, (_, index) => <div key={index} className="log-cell">
        <div className="group">
          <SkeletonText className="w-2/3 text-caption" />
          <Skeleton className="h-2.5" />
          <SkeletonText className="w-1/2 text-caption" />
        </div>
      </div>)}
    </div>
  </div>;
}

export function LogSkeleton() {
  return <LoadingRegion label="Loading logs" className="min-w-0">
    {Array.from({ length: 3 }, (_, index) => <div key={index} className="grid min-w-0 grid-cols-[var(--spacing-log-time)_minmax(0,1fr)] gap-x-4 border-b border-ui-stroke py-5 first:pt-0 last:border-b-0">
      <SkeletonText className="w-full text-caption" /><div className="min-w-0"><div className="mb-4"><SkeletonText className="w-2/5 text-heading" /></div>
        <div className="flex flex-col gap-3"><div className="flex items-center gap-3"><Skeleton className="size-3.5 shrink-0" /><SkeletonText className="w-4/5 text-body" /></div>
          {index === 1 && <div className="overflow-hidden rounded-lg border border-ui-stroke bg-ui-table"><div className="border-b border-ui-stroke px-3 py-3"><SkeletonText className="w-1/3 text-control" /></div>{[0, 1, 2].map(row => <div key={row} className="flex items-center gap-3 border-b border-ui-stroke px-3 py-2.5 last:border-b-0"><SkeletonText className="w-log-time text-caption" /><SkeletonText className="w-1/3 text-body" /><SkeletonText className="ml-auto w-1/4 text-body" /></div>)}</div>}
        </div>
      </div>
    </div>)}
  </LoadingRegion>;
}

export function RunPanelRegion({ children, regionRef }: { children?: ReactNode; regionRef?: Ref<HTMLElement> }) {
  const loaded = children !== undefined;
  return <section ref={regionRef} id={loaded ? DASHBOARD_LOGS_REGION_ID : undefined} tabIndex={loaded ? -1 : undefined} aria-label="Selected run logs"
    className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-ui-stroke bg-ui-panel",
      loaded && "font-ui text-ui-primary [--ds-control-bg:var(--ui-fill)] [--ds-control-fg:var(--ui-primary)] [--ds-control-bg-hover:var(--ui-hover)] [--ds-border-strong:var(--ui-stroke-control)] [--ds-focus-ring:var(--ui-info)]", regionRef && dsFocus)}>
    {children ?? <>
      <header className="shrink-0 border-b border-ui-stroke bg-ui-table px-4 py-3"><div className="flex min-h-6 min-w-0 items-center"><SkeletonText className="w-60 text-heading" /></div></header>
      <LogTimelineSkeleton />
      <div className="min-h-0 flex-1 overflow-hidden"><LogFeedPadding><LogSkeleton /></LogFeedPadding></div>
    </>}
  </section>;
}
