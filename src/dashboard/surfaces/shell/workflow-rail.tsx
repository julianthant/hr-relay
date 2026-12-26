import { useCallback, useMemo } from "react";
import { UNAVAILABLE_WORKFLOW_ID } from "../../../models/dashboard/projection.js";
import { workflowNavigationGroups } from "./workflow-rail-model.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { WorkflowNavigation } from "./workflow-navigation.js";

export function WorkflowRail({ workflows, counts, active, onSelect, onStart, canStart }: {
  onStart?: (id: string) => void; canStart?: (id: string) => boolean;
  workflows: readonly WorkflowCatalogEntry[]; counts?: ReadonlyMap<string, number>; active: string;
  onSelect: (id: string) => void;
}) {
  const groups = useMemo(() => workflowNavigationGroups(workflows), [workflows]);
  const description = useCallback((id: string) => {
    const count = (counts?.get(id) ?? 0) + (id === active ? counts?.get(UNAVAILABLE_WORKFLOW_ID) ?? 0 : 0);
    return count > 0 ? `${count} running` : undefined;
  }, [counts, active]);
  return <WorkflowNavigation label="Workflows" groups={groups} active={active} onSelect={onSelect} description={description} onStart={onStart} canStart={canStart} />;
}
