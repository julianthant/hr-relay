import type { ReactNode } from "react";
import type { FrontendBootstrapWire } from "../../models/dashboard/bootstrap.js";
import type { DashboardClient } from "../client/index.js";
import type { DemoTheme } from "../ds/theme/theme.js";
import type { useToasts } from "../ds/primitives/toast-model.js";
import type { PersonPreferencesOwner } from "../state/person-preferences-model.js";
import type { RunStartWorkflow } from "../surfaces/run-start/run-start.js";
import type { AccountPage } from "../surfaces/settings/account/account-settings.js";
import type { AccountDeletionControl } from "../surfaces/settings/general/delete-account-model.js";
import type { DashboardAuthority } from "./dashboard-app-model.js";
import type { NativeRouteHistory, PopstateRouteHandler } from "./navigation/route-history-model.js";
import type { AppRouteState } from "./navigation/url-state.js";
import type { RouteSetter } from "./navigation/view-route-model.js";
import type { QueueView } from "./queue-view-model.js";
import type { WorkflowComposition } from "./workflow-sources.js";

export type WorkspaceEpoch = Readonly<{ client: DashboardClient; bootstrap: FrontendBootstrapWire }>;
export type ShowToast = ReturnType<typeof useToasts>["toast"];
export type ComposeWorkflows = (workflows: readonly RunStartWorkflow[]) => WorkflowComposition;

export interface WorkspaceNavigationInput {
  readonly route: AppRouteState;
  readonly setRoute: RouteSetter;
  readonly onPopstateRef: { current: PopstateRouteHandler | undefined };
  readonly nativeHistory: NativeRouteHistory;
}

export interface WorkspaceInput {
  readonly profile: Readonly<{
    target?: DashboardAuthority["profileTarget"];
    deleteAccount?: AccountDeletionControl | undefined;
    deletionNotice?: ReactNode;
    accountPage?: AccountPage;
    duoSetup?: ReactNode;
  }>;
  readonly preferences: PersonPreferencesOwner;
  readonly workflowComposition: ComposeWorkflows;
  readonly boot: FrontendBootstrapWire;
  readonly navigation: WorkspaceNavigationInput;
  readonly appearance: Readonly<{ theme: DemoTheme; onToggleTheme: () => void }>;
  readonly queueView: QueueView;
}
