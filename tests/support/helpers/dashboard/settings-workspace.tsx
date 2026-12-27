import { useMemo, type ReactNode } from "react";
import { useWorkspaceCatalog } from "../../../../src/dashboard/app/workspace-catalog-model.js";
import { useWorkspaceScope } from "../../../../src/dashboard/app/workspace-command-scope-model.js";
import { useWorkspaceDay } from "../../../../src/dashboard/app/workspace-day-model.js";
import { DashboardCommandBindingProvider } from "../../../../src/dashboard/state/client-context.js";
import { useDashboardClient } from "../../../../src/dashboard/state/client-context-model.js";
import type { FrontendBootstrapWire } from "../../../../src/models/dashboard/bootstrap.js";
import type { RunHistoryTarget } from "../../../../src/models/dashboard/run-history.js";
import { MOCK_WORKFLOW_COMPOSITION } from "./mock-world/workflow-composition.js";

const route = { start: false };
const composition = () => ({ ...MOCK_WORKFLOW_COMPOSITION([]), servedDay: false });

export function SettingsWorkspace({ boot, profileTarget, children }: {
  boot: FrontendBootstrapWire; profileTarget: RunHistoryTarget; children: ReactNode;
}) {
  const client = useDashboardClient();
  const epoch = useMemo(() => Object.freeze({ client, bootstrap: boot, profileTarget }), [client, boot, profileTarget]);
  const catalog = useWorkspaceCatalog(boot, composition);
  const dayView = useWorkspaceDay(epoch, route, catalog);
  const { binding } = useWorkspaceScope({ actorId: boot.actor.id, dayView, toast: () => "",
    authority: { epoch, catalog: catalog.workflowCatalog, profileTarget, route, workflowId: "" } });
  return <DashboardCommandBindingProvider binding={binding}>{children}</DashboardCommandBindingProvider>;
}
