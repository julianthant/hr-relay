import { useContext, type ReactNode } from "react";
import { BodySection, Field, FormGroup, PageHeading, ResultRow, Skeleton } from "../../../ds/ui.js";
import { dsBorder, dsRadius, dsText } from "../../../ds/theme/tokens.js";
import { OpeningWaitContext, SkeletonWaitContext, useSkeletonWait } from "../../../ds/primitives/skeleton-wait-model.js";
import { GENERAL_RUN_GROUPS } from "../../settings/general/general-groups-model.js";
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

export function GeneralLayout({ assistant, children }: { assistant: ReactNode; children: ReactNode }) {
  return <section className="settings-compact-page">
    <PageHeading title="General" />
    {assistant}
    {children}
  </section>;
}

const APP_LOADING = { title: "App", rows: 4, singleLine: [0, 1, 2, 3] };

function generalLoadingGroups(contentOnly: boolean) {
  const assistant = contentOnly ? [] : [{ title: "Assistant", rows: 4, singleLine: [] as number[] }];
  const runs = GENERAL_RUN_GROUPS.map(group => ({ title: group.title, rows: group.rows.length, singleLine: group.rows.map((_, row) => row) }));
  return [...assistant, APP_LOADING, ...runs];
}

export function GeneralSkeleton({ contentOnly = true }: { contentOnly?: boolean }) {
  const waiting = useContext(OpeningWaitContext);
  return <SkeletonWaitContext.Provider value={waiting}>
    <SettingsLoadingLayout section="general" title="General" groups={generalLoadingGroups(contentOnly)} contentOnly={contentOnly} />
  </SkeletonWaitContext.Provider>;
}

export function SettingsLoadingLayout({ section, title, contentOnly, groups }: {
  section: "general" | "performance" | "credentials"; title: string; contentOnly: boolean;
  groups: readonly { title: string; rows: number; singleLine?: readonly number[] }[];
}) {
  return <section className="settings-compact-page" data-settings-loading={section}>
    {!contentOnly && <PageHeading title={title} />}
    <LoadingRegion label={`Loading ${title.toLowerCase()}`} className="settings-compact-form">
      <div className="ds-body-stack">
        {groups.map(group => <BodySection key={group.title} title={group.title}>
          <FormGroup label={`${group.title} loading`}>
            <SettingsRowsSkeleton rows={group.rows} singleLine={group.singleLine ?? []}
              presentation={group.title === "Additional limits" ? "disclosure" : "field"} />
          </FormGroup>
        </BodySection>)}
      </div>
    </LoadingRegion>
  </section>;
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

const UNREAD_STEPS = ["first", "second", "third", "fourth"];

export function LogTimelineSkeleton({ stepIds = UNREAD_STEPS, statusLine = true }: { stepIds?: readonly string[]; statusLine?: boolean }) {
  return <div aria-hidden className="shrink-0 border-b border-ui-stroke px-4 py-2">
    <ol className="log-strip">{stepIds.map(id => <li key={id} className="log-cell"><div className="group">
      <SkeletonText className="w-2/3 text-caption" />
      <Skeleton className="h-2.5" />
      {statusLine && <div className="log-meta text-caption"><div><SkeletonText className="w-1/3" /></div></div>}
    </div></li>)}</ol>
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

export function RunPanelSkeleton() {
  return <section aria-label="Selected run logs" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-ui-stroke bg-ui-panel">
    <header className="shrink-0 border-b border-ui-stroke bg-ui-table px-4 py-3"><div className="flex min-h-6 min-w-0 items-center"><SkeletonText className="w-60 text-heading" /></div></header>
    <LogTimelineSkeleton />
    <div className="min-h-0 flex-1 overflow-hidden"><LogFeedPadding><LogSkeleton /></LogFeedPadding></div>
  </section>;
}
