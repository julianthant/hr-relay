import { useMemo, useRef } from "react";
import { useToasts } from "../ds/primitives/toast-model.js";
import { useApplicationLifecycle } from "../state/application-lifecycle-model.js";
import { useDashboardClient } from "../state/client-context-model.js";
import { useConfirmCloseDuringRun } from "./confirm-close-during-run.js";
import { useWorkspaceApplication } from "./workspace-application-model.js";
import { useWorkspaceCatalog } from "./workspace-catalog-model.js";
import { usePreferenceConnection, useWorkspaceScope } from "./workspace-command-scope-model.js";
import { useWorkspaceDay } from "./workspace-day-model.js";
import type { WorkspaceInput } from "./workspace-input.js";
import { useWorkspaceLaunch, useWorkspaceNavigation } from "./workspace-navigation-model.js";
import { useWorkspaceRows } from "./workspace-rows-model.js";
import { useWorkspaceCommands } from "./workspace-shell-command-model.js";
import { useWorkspaceWorkflow } from "./workspace-workflow-model.js";

export type WorkspaceBase = ReturnType<typeof useWorkspaceBase>;

export function useWorkspaceBase({ profile, preferences, workflowComposition, boot, navigation: routing }: WorkspaceInput) {
  const client = useDashboardClient(), { toast } = useToasts(), { route, setRoute } = routing;
  const epoch = useMemo(() => Object.freeze({ client, bootstrap: boot, profileTarget: profile.target }), [client, boot, profile.target]);
  const lifecycle = useApplicationLifecycle(client, epoch);
  const catalog = useWorkspaceCatalog(boot, workflowComposition);
  const dayView = useWorkspaceDay(epoch, route, catalog);
  const rows = useWorkspaceRows(epoch, route, catalog, dayView);
  const workflow = useWorkspaceWorkflow({ catalog, dayView, rows, setRoute, toast });
  const launch = useWorkspaceLaunch(routing, epoch, rows.activeWorkflowId, toast);
  const routeRef = useRef(route);
  routeRef.current = route;
  const commandScope = useWorkspaceScope({ actorId: boot.actor.id, dayView, toast,
    authority: { epoch, catalog: catalog.workflowCatalog, profileTarget: profile.target, route, workflowId: rows.activeWorkflowId } });
  const { confirmCloseDuringRun } = usePreferenceConnection(preferences, commandScope, dayView, { settingsOpen: route.settings !== undefined, toast });
  const commands = useWorkspaceCommands({ commandScope, dayView, rows, workflow, routeRef, setRoute, toast, initialResults: catalog.harness?.commandResults ?? [] });
  const application = useWorkspaceApplication(lifecycle, commandScope, commands.execute, dayView.clock);
  useConfirmCloseDuringRun(confirmCloseDuringRun, application.runsActive);
  const navigation = useWorkspaceNavigation(routing, dayView, rows.queueAvailable ? rows.activeWorkflowId : "", profile.duoSetup !== undefined);
  return { boot, toast, route, setRoute, routeRef, catalog, dayView, rows, workflow, launch, commandScope, commands, application, navigation };
}
