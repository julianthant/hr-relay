import { createElement, memo, useLayoutEffect, useMemo, useRef } from "react";
import { Search } from "lucide-react";
import { EmptyState, SearchInput, Tooltip } from "../../ds/ui.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { runPickerGroups } from "./run-start-picker-model.js";
import { categoryIcon } from "../shell/workflow-rail-model.js";
import { WorkflowHarnessTag } from "../shell/workflow-harness-tag.js";

type PickerNode = ReturnType<typeof runPickerGroups>[number]["entries"][number];
type PickerReason = Extract<WorkflowCatalogEntry["launch"], { state: "unavailable" }>;

function PickerEntry({ node, selected, locked, reason, onChange }: {
  node: PickerNode; selected: boolean; locked: boolean; reason: PickerReason | undefined; onChange: (id: string) => void;
}) {
  const button = <button type="button" aria-current={selected ? "page" : undefined} aria-label={node.entry.label} className={`${dsFocus} disabled:pointer-events-none disabled:text-ui-muted`}
      disabled={locked || reason !== undefined} aria-description={reason?.reason} onClick={() => onChange(node.entry.id)}>
      <span className="truncate">{node.entry.label}</span>{node.harness && <WorkflowHarnessTag harness={node.harness} />}
      {reason !== undefined && <span className="ml-auto shrink-0 text-caption text-ui-muted">{reason.label}</span>}
    </button>;
  return <Tooltip content={reason?.reason ?? node.entry.label} side="right" variant="wrap" whenCut={reason === undefined}><li>{button}</li></Tooltip>;
}

export const RunWorkflowPicker = memo(function RunWorkflowPicker({ catalog, value, locked = false, onChange, query, onQuery }: {
  catalog: readonly WorkflowCatalogEntry[]; value: string; locked?: boolean; onChange: (id: string) => void; query: string; onQuery: (query: string) => void;
}) {
  const groups = useMemo(() => runPickerGroups(catalog, query), [catalog, query]);
  const unavailable = useMemo(() => new Map(catalog.flatMap(entry => entry.launch.state === "unavailable" ? [[entry.id, entry.launch] as const] : [])), [catalog]);
  const rail = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const scroller = rail.current?.querySelector<HTMLElement>(".workflow-rail-groups");
    if (scroller === null || scroller === undefined) return;
    scroller.scrollTop = 0;
    const selected = scroller.querySelector<HTMLElement>('button[aria-current="page"]');
    if (selected === null) return;
    const overflow = selected.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
    if (overflow > 0) scroller.scrollTop = overflow;
  }, [value]);
  return <aside ref={rail} className="launch-workflow-rail launch-picker flex min-h-0 shrink-0 flex-col border-r border-ui-stroke">
    <div className="launch-picker-search"><SearchInput aria-label="Filter workflows" placeholder="Search" value={query} onClear={() => onQuery("")} onChange={event => onQuery(event.target.value)} /></div>
    {groups.length > 0 ? <nav aria-label="Workflow" className="workflow-rail"><div className="workflow-rail-groups">{groups.map(group =>
      <section key={group.label} className="workflow-rail-group">
        {group.label !== "" && <h3>{createElement(categoryIcon(group.label), { "aria-hidden": true, className: "size-3.5 shrink-0" })}{group.label}</h3>}
        <ul className="m-0 list-none p-0">{group.entries.flatMap(node => [node, ...node.members]).map(node =>
          <PickerEntry key={node.entry.id} node={node} selected={value === node.entry.id} locked={locked} reason={unavailable.get(node.entry.id)} onChange={onChange} />)}</ul>
      </section>)}</div></nav>
      : <div role="status" className="flex flex-1 justify-center"><EmptyState icon={<Search aria-hidden />} title="No matches" /></div>}
  </aside>;
});
