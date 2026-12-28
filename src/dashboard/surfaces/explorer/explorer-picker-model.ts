import type { ExplorerWorkflowWire } from "../../../models/dashboard/explorer.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";

export type ExplorerPickerEntry = Readonly<{ id: string; title: string; depth: number }>;

export const explorerPicker = [
  "[&:enabled:not(:focus-visible,[aria-invalid=true])]:[--ds-picker-bg:var(--ui-panel)]",
  "[--ds-control-border:light-dark(color-mix(in_srgb,var(--ui-stroke-control)_95%,var(--ui-panel)),color-mix(in_srgb,var(--ui-stroke-control)_84%,var(--ui-panel)))]",
  "[&:enabled:not(:hover,:focus-visible,[aria-invalid=true])]:[border-color:var(--ui-stroke)_var(--ui-stroke)_var(--ds-control-border)]!",
  "[&:where(:enabled:hover)]:[--ds-control-border:color-mix(in_srgb,var(--ui-stroke-control)_88%,var(--ui-muted))]",
  "focus-visible:[--ds-control-border:var(--ui-info)]",
  "disabled:[--ds-control-border:var(--ui-stroke-control)]",
  "aria-invalid:[--ds-control-border:var(--ui-danger)]!",
].join(" ");

const startedBy = (workflow: ExplorerWorkflowWire): readonly string[] =>
  workflow.reviewSpec.steps.flatMap(step => step.blocks.flatMap(block => block.kind === "starts" ? [block.workflowId] : []));

export function explorerPickerEntries(catalog: readonly WorkflowCatalogEntry[]): readonly ExplorerPickerEntry[] {
  return catalog.filter(entry => entry.source === "served").map(entry => ({ id: entry.id, title: entry.label, depth: 0 }));
}

export function explorerMainWorkflowId(chosen: string, entries: readonly ExplorerPickerEntry[], wire: readonly ExplorerWorkflowWire[] | undefined): string | undefined {
  if (entries.some(entry => entry.id === chosen)) return chosen;
  const byId = new Map((wire ?? []).map(workflow => [String(workflow.id), workflow]));
  const reaches = (fromId: string, targetId: string, seen: Set<string>): boolean => {
    const workflow = byId.get(fromId);
    if (workflow === undefined || seen.has(fromId)) return false;
    seen.add(fromId);
    return startedBy(workflow).some(childId => childId === targetId || reaches(childId, targetId, seen));
  };
  return (chosen !== "" ? entries.find(entry => reaches(entry.id, chosen, new Set())) : undefined)?.id ?? entries[0]?.id;
}
