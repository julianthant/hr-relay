import { useMemo } from "react";
import { ClipboardList } from "lucide-react";
import { EmptyState } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { FieldRow, FieldRows } from "../../shared/steps/field-row.js";
import { PageCard } from "../../shared/steps/page-card.js";
import type { LogStep } from "../logs/log-feed-model.js";
import { CaptureNamesContext } from "../logs/log-capture-viewer-model.js";
import { LogScreenshots } from "../logs/log-screenshots.js";
import { sameSecondNames, submitPresentation } from "../logs/log-screenshots-model.js";
import { RosterRows } from "../logs/pick-table.js";
import { keepPanelFocus } from "../run-view-model.js";
import { runDataGroups, type RunDataGroup, type RunSummary } from "./run-data-model.js";

function stepCard({ id, title, system, fields, roster, screenshots }: RunDataGroup) {
  const presentation = screenshots.every(shot => submitPresentation([shot])) ? "submit" : undefined;
  return <PageCard heading="h3" key={id} title={title} mode={system}>
    {fields.length > 0 && <FieldRows padded>{fields.map(({ id: field, ...row }) => <FieldRow key={field} {...row} />)}</FieldRows>}
    {roster && <div className={cn("px-3 py-1", fields.length > 0 && "border-t border-ui-stroke")}>
      <div className={roster.sources.length > 3 ? "max-w-[420px]" : undefined}><RosterRows comparison={roster} /></div>
    </div>}
    {screenshots.length > 0 && <div className={cn("p-3", (fields.length > 0 || roster) && "border-t border-ui-stroke")}>
      <LogScreenshots deferred screenshots={screenshots} presentation={presentation} />
    </div>}
  </PageCard>;
}

export function RunData({ steps, covered, summary: { facts, ended } }: { steps: readonly LogStep[]; covered: boolean; summary: RunSummary }) {
  const groups = useMemo(() => runDataGroups(steps), [steps]);
  const captureNames = useMemo(() => sameSecondNames(groups.flatMap(({ screenshots }) => screenshots)), [groups]);
  const empty = facts.length === 0 && groups.length === 0;
  return <div ref={keepPanelFocus} role="region" aria-label="Run data" tabIndex={0}
    className={cn("@container absolute inset-0 overflow-y-auto bg-ui-panel px-4 py-5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ui-info", !covered && "visible")}>
    {empty ? <EmptyState icon={<ClipboardList aria-hidden />} className="h-full" title={ended ? "No data recorded" : "No data recorded yet"} />
      : <div className="flex flex-col gap-4">
        {facts.length > 0 && <PageCard heading="h3" title="Key facts"><FieldRows padded>
          {facts.map(({ label, value }) => <FieldRow key={label} kind="read" label={label} value={value} />)}
        </FieldRows></PageCard>}
        <CaptureNamesContext.Provider value={captureNames}>{groups.map(stepCard)}</CaptureNamesContext.Provider>
      </div>}
  </div>;
}
