import { useMemo } from "react";
import { ClipboardList } from "lucide-react";
import { EmptyState } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { DASHBOARD_LOGS_REGION_ID } from "../../settings/settings-model.js";
import { FieldRow, FieldRows } from "../../shared/steps/field-row.js";
import { PageCard } from "../../shared/steps/page-card.js";
import type { LogStep } from "../logs/log-feed-model.js";
import { runDataGroups, type RunSummary } from "./run-data-model.js";

function keepPanelFocus(node: HTMLDivElement) {
  return () => {
    if (node.contains(document.activeElement)) node.closest<HTMLElement>(`#${DASHBOARD_LOGS_REGION_ID}`)?.focus({ preventScroll: true });
  };
}

export function RunData({ steps, covered, summary: { facts, ended } }: { steps: readonly LogStep[]; covered: boolean; summary: RunSummary }) {
  const groups = useMemo(() => runDataGroups(steps), [steps]);
  const empty = facts.length === 0 && groups.length === 0;
  return <div ref={keepPanelFocus} role="region" aria-label="Run data" tabIndex={0}
    className={cn("@container absolute inset-0 overflow-y-auto bg-ui-panel px-4 py-5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ui-info", !covered && "visible")}>
    {empty ? <EmptyState icon={<ClipboardList aria-hidden />} className="h-full" title={ended ? "No data recorded" : "No data recorded yet"} />
      : <div className="flex flex-col gap-4">
        {facts.length > 0 && <PageCard heading="h3" title="Key facts"><FieldRows padded>
          {facts.map(({ label, value }) => <FieldRow key={label} kind="read" label={label} value={value} />)}
        </FieldRows></PageCard>}
        {groups.map(group => <PageCard heading="h3" key={group.id} title={group.title} mode={group.system}><FieldRows padded>
          {group.fields.map(({ id, ...field }) => <FieldRow key={id} {...field} />)}
        </FieldRows></PageCard>)}
      </div>}
  </div>;
}
