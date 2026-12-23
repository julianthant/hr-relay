import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { EmptyState, Switch } from "../../ds/ui.js";
import { formatDayTime } from "../../lib/date-format.js";
import { PlanFact, RerunComparison } from "./rerun.js";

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
