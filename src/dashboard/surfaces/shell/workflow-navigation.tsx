import { createElement, memo, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { Tooltip } from "../../ds/ui.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import type { WorkflowCategoryGroup, WorkflowGroupEntry } from "../workflows/workflow-category.js";
import { categoryIcon, type WorkflowNavigationEntry } from "./workflow-rail-model.js";
import { WorkflowHarnessTag } from "./workflow-harness-tag.js";

const WorkflowNavigationRow = memo(function WorkflowNavigationRow({ node, selected, onSelect, metadata, unavailable, description, onStart }: {
  node: WorkflowGroupEntry<WorkflowNavigationEntry>; selected: boolean; onSelect: (id: string) => void; metadata?: ReactNode; unavailable?: string; description?: string; onStart?: (id: string) => void;
}) {
  const button = <button type="button" aria-current={selected ? "page" : undefined} aria-label={node.entry.label}
    className={`${dsFocus} disabled:pointer-events-none disabled:text-ui-muted`} disabled={unavailable !== undefined}
    aria-description={unavailable ?? description} onClick={() => onSelect(node.entry.id)}>
    <span className="truncate">{node.entry.label}</span>{node.harness && <WorkflowHarnessTag harness={node.harness} />}{metadata}
  </button>;
  const row = unavailable === undefined ? <Tooltip side="right" sideOffset={onStart ? 24 + 4 + 8 : undefined} content={node.entry.label} whenCut>{button}</Tooltip>
    : <Tooltip side="right" variant="wrap" content={unavailable}><span className="flex min-w-0">{button}</span></Tooltip>;
  if (onStart === undefined || unavailable !== undefined) return row;
  return <div className="workflow-rail-item">{row}<Tooltip side="right" sideOffset={4 + 8} content={`Start run: ${node.entry.label}`}>
    <button type="button" className={`workflow-rail-start ${dsFocus}`} aria-label={`Start run: ${node.entry.label}`}
      onClick={() => onStart(node.entry.id)}><Plus aria-hidden className="size-3.5" /></button>
  </Tooltip></div>;
});

function WorkflowNavigationEntries({ nodes, active, onSelect, metadata, unavailable, description, onStart, canStart }: {
  onStart?: (id: string) => void; canStart?: (id: string) => boolean;
  nodes: readonly WorkflowGroupEntry<WorkflowNavigationEntry>[]; active: string; onSelect: (id: string) => void; metadata?: (id: string) => ReactNode;
  unavailable?: (id: string) => string | undefined; description?: (id: string) => string | undefined;
}) {
  return <ul className="m-0 list-none p-0">{nodes.map(node => <li key={node.entry.id}>
    <WorkflowNavigationRow node={node} selected={active === node.entry.id} onSelect={onSelect} metadata={metadata?.(node.entry.id)} unavailable={unavailable?.(node.entry.id)} description={description?.(node.entry.id)} onStart={canStart?.(node.entry.id) ? onStart : undefined} />
    {node.members.length > 0 && <div className="pl-[var(--ds-space-cozy)]"><ul aria-label={`Proving harnesses of ${node.entry.label}`} className="m-0 list-none p-0">
      {node.members.map(member => <li key={member.entry.id}><WorkflowNavigationRow node={member} selected={active === member.entry.id} onSelect={onSelect} metadata={metadata?.(member.entry.id)} unavailable={unavailable?.(member.entry.id)} description={description?.(member.entry.id)} onStart={canStart?.(member.entry.id) ? onStart : undefined} /></li>)}
    </ul></div>}
  </li>)}</ul>;
}

export const WorkflowNavigation = memo(function WorkflowNavigation({ groups, active, onSelect, label, metadata, unavailable, description, onStart, canStart }: {
  onStart?: (id: string) => void; canStart?: (id: string) => boolean;
  description?: (id: string) => string | undefined;
  groups: readonly WorkflowCategoryGroup<WorkflowNavigationEntry>[]; active: string; onSelect: (id: string) => void; label: string; metadata?: (id: string) => ReactNode; unavailable?: (id: string) => string | undefined;
}) {
  return <nav aria-label={label} className="workflow-rail"><div className="workflow-rail-groups">{groups.map(group =>
    <section key={group.label} className="workflow-rail-group">
      {group.label !== "" && <h3>{createElement(categoryIcon(group.label), { "aria-hidden": true, className: "size-3.5 shrink-0" })}{group.label}</h3>}
      <WorkflowNavigationEntries nodes={group.entries} active={active} onSelect={onSelect} metadata={metadata} unavailable={unavailable}
        description={description} onStart={onStart} canStart={canStart} />
    </section>)}</div></nav>;
});
