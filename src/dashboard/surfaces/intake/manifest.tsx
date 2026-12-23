import type { ReactNode } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { Button, EmptyState } from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";
import { formatDayTime } from "../../lib/date-format.js";
import { cn } from "../../lib/class-names.js";
import type { IntakeListPageController } from "./intake-list-page-model.js";
import { RerunComparison } from "./rerun.js";

export function ListPager<T>({ label, page }: { label: string; page: IntakeListPageController<T> }) {
  if (page.pageCount === 1) return null;
  return <div className="flex items-center justify-between gap-[var(--ds-space-tight)]">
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
  return <div className="flex gap-[var(--ds-space-cozy)] py-[var(--ds-space-snug)]">
    <dt className={cn(dsText.ui, "w-40 shrink-0 text-[color:var(--ds-fg-muted)]")}>{label}</dt>
    <dd className={cn(dsText.ui, "m-0 min-w-0 text-[color:var(--ds-fg)]")}>{children}</dd>
  </div>;
}

function startedCounts({ manifest }: IntakeSessionWire) {
  return manifest === undefined ? undefined
    : { runs: manifest.totals.valid, excluded: manifest.totals.excluded, corrected: manifest.totals.corrected, at: manifest.createdAt };
}

function plannedCounts({ validation, corrections }: IntakeSessionWire) {
  return validation.state === "none" ? undefined
    : { runs: validation.validRows, excluded: validation.excluded.length, corrected: corrections.length, at: undefined };
}

export function StartStepView({ session }: { session: IntakeSessionWire }) {
  if (session.state !== "enqueued" && session.reservedManifestId === undefined) {
    return <EmptyState title="This older session cannot start runs" description="Upload the file again." />;
  }
  const counts = startedCounts(session) ?? plannedCounts(session);
  if (counts === undefined) return <EmptyState title="Rows not checked yet" />;
  return <div className="flex min-w-0 flex-col gap-[var(--ds-space-section)]">
    <dl className="m-0 flex flex-col">
      <PlanFact label={counts.at === undefined ? "Runs to start" : "Runs started"}>{String(counts.runs)}</PlanFact>
      {counts.at !== undefined && <PlanFact label="Started">{formatDayTime(counts.at)}</PlanFact>}
      {counts.excluded > 0 && <PlanFact label="Excluded rows">{String(counts.excluded)}</PlanFact>}
      {counts.corrected > 0 && <PlanFact label="Corrected cells">{String(counts.corrected)}</PlanFact>}
    </dl>
    <RerunComparison session={session} />
  </div>;
}
