import type { ReactNode } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { Button, EmptyState, Switch } from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";
import { formatDayTime } from "../../lib/date-format.js";
import { cn } from "../../lib/class-names.js";
import type { IntakeListPageController } from "./intake-list-page-model.js";
import { RerunComparison } from "./rerun.js";

export function ListPager<T>({ label, page }: { label: string; page: IntakeListPageController<T> }) {
  if (page.pageCount === 1) return null;
  return <div className="flex shrink-0 items-center justify-between gap-[var(--ds-space-tight)]">
    <span aria-live="polite" className={cn(dsText.body, "tabular-nums text-[color:var(--ds-fg-muted)]")}>
      {`${String(page.firstItem)}–${String(page.lastItem)} of ${String(page.totalItems)}`}
    </span>
    <div role="group" aria-label={`${label} pages`} className="flex gap-[var(--ds-space-tight)]">
      <Button size="sm" variant="secondary" disabled={page.pageIndex === 0} onClick={() => page.goToPage(page.pageIndex - 1)}>Previous</Button>
      <Button size="sm" variant="secondary" disabled={page.pageIndex === page.pageCount - 1} onClick={() => page.goToPage(page.pageIndex + 1)}>Next</Button>
    </div>
  </div>;
}

export function PlanFact({ label, children }: { label: string; children: ReactNode }) {
  return <RunListRow title={label}><span className={cn(dsText.body, "text-right tabular-nums text-[color:var(--ds-fg)]")}>{children}</span></RunListRow>;
}

function startedCounts({ manifest }: IntakeSessionWire) {
  return manifest === undefined ? undefined
    : { runs: manifest.totals.valid, excluded: manifest.totals.excluded, corrected: manifest.totals.corrected, at: manifest.createdAt };
}

function plannedCounts({ validation, corrections }: IntakeSessionWire) {
  return validation.state === "none" ? undefined
    : { runs: validation.validRows, excluded: validation.excluded.length, corrected: corrections.length, at: undefined };
}

type DryRun = Readonly<{ supported: boolean; checked: boolean; locked: boolean; onChange: (next: boolean) => void }>;

export function StartStepView({ session, dryRun }: { session: IntakeSessionWire; dryRun: DryRun }) {
  const closed = session.state === "enqueued" || session.state === "discarded";
  if (session.state !== "enqueued" && session.reservedManifestId === undefined) {
    return <EmptyState title="This older session cannot start runs" description="Upload the file again." />;
  }
  const counts = startedCounts(session) ?? plannedCounts(session);
  if (counts === undefined) return <EmptyState title="Rows not checked yet" />;
  return <>
    <RunList title="Plan">
      <PlanFact label={counts.at === undefined ? "Runs to start" : "Runs started"}>{String(counts.runs)}</PlanFact>
      {counts.at !== undefined && <PlanFact label="Started">{formatDayTime(counts.at)}</PlanFact>}
      {counts.excluded > 0 && <PlanFact label="Excluded rows">{String(counts.excluded)}</PlanFact>}
      {counts.corrected > 0 && <PlanFact label="Corrected cells">{String(counts.corrected)}</PlanFact>}
    </RunList>
    {dryRun.supported && !closed && <RunList title="Options">
      <RunListRow title="Dry run">
        <Switch hideLabel label="Dry run" checked={dryRun.checked} disabled={dryRun.locked} onCheckedChange={dryRun.onChange} className="!min-h-0 !w-auto !py-0" />
      </RunListRow>
    </RunList>}
    <RerunComparison session={session} />
  </>;
}
