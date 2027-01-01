import { useMemo } from "react";
import { ClipboardList } from "lucide-react";
import { EmptyState } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { DashboardClientContext } from "../../../state/client-context-model.js";
import { FieldRow, FieldRows } from "../../shared/steps/field-row.js";
import { PageCard } from "../../shared/steps/page-card.js";
import type { LogStep } from "../logs/log-feed-model.js";
import { CaptureNamesContext } from "../logs/log-capture-viewer-model.js";
import { LogScreenshots } from "../logs/log-screenshots.js";
import { captureNames, submitPresentation } from "../logs/log-screenshots-model.js";
import { RosterRows } from "../logs/pick-table.js";
import { emptyDataTitle, runDataGroups, type RunDataGroup, type RunDataMemory, type RunSummary } from "./run-data-model.js";

function stepCard({ id, title, system, fields, roster, screenshots }: RunDataGroup) {
  const presentation = screenshots.every(shot => submitPresentation([shot])) ? "submit" : undefined;
  return <PageCard heading="h3" key={id} title={title} mode={system}>
    {fields.length > 0 && <FieldRows padded>{fields.map(({ id: field, ...row }) => <FieldRow key={field} {...row} />)}</FieldRows>}
    {roster && <div className={cn("px-3 py-1", fields.length > 0 && "border-t border-ui-stroke")}><RosterRows comparison={roster} /></div>}
    {screenshots.length > 0 && <div className={cn("p-3", (fields.length > 0 || roster) && "border-t border-ui-stroke")}>
      <LogScreenshots deferred screenshots={screenshots} presentation={presentation} />
    </div>}
  </PageCard>;
}

function keyFacts({ facts, factsUnavailable }: RunSummary) {
  if (facts.length === 0 && !factsUnavailable) return null;
  return <PageCard heading="h3" title="Key facts">
    {factsUnavailable ? <p className="m-0 px-3 py-3 text-body text-ui-secondary">Unavailable</p>
      : <FieldRows padded>{facts.map(({ label, value }) => <FieldRow key={label} kind="read" label={label} value={value} />)}</FieldRows>}
  </PageCard>;
}

type RunDataProps = Readonly<{ steps: readonly LogStep[]; covered: boolean; summary: RunSummary; memory: RunDataMemory }>;

export function RunData({ steps, covered, summary, memory }: RunDataProps) {
  const groups = useMemo(() => runDataGroups(steps), [steps]);
  const names = useMemo(() => captureNames(groups.map(({ screenshots }) => screenshots)), [groups]);
  const empty = summary.facts.length === 0 && groups.length === 0;
  return <DashboardClientContext.Provider value={memory.client}><div ref={memory.attach} role="region" aria-label="Run data" tabIndex={0}
    className={cn("@container absolute inset-0 overflow-y-auto bg-ui-panel px-4 py-5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ui-info", !covered && "visible")}>
    {empty ? <EmptyState icon={<ClipboardList aria-hidden />} className="h-full" title={emptyDataTitle(summary, steps)} />
      : <div className="flex flex-col gap-4">
        {keyFacts(summary)}
        <CaptureNamesContext.Provider value={names}>{groups.map(stepCard)}</CaptureNamesContext.Provider>
      </div>}
  </div></DashboardClientContext.Provider>;
}
