import type { FrontendBootstrapWire } from "../../models/dashboard/bootstrap.js";
import type { RunHistoryTarget } from "../../models/dashboard/run-history.js";
import type { DashboardClient } from "../client/index.js";
import type { DashboardDayState } from "../state/use-dashboard-day.js";
import { SETTINGS_GEAR_ID } from "../surfaces/settings/settings-model.js";
import { visibleFocusTarget } from "../surfaces/shell/mac-window-model.js";
import type { WorkflowCatalogEntry } from "../surfaces/workflows/workflow-catalog-model.js";
import type { AppRouteState } from "./navigation/url-state.js";
import type { CommandExecutionScope, CommandExecutor, CommandOutcome } from "./commands/command-executor.js";

export interface DashboardCommandBinding {
  readonly authority: DashboardAuthority;
  readonly executor: CommandExecutor;
  readonly scope: CommandExecutionScope;
  readonly feedback: (outcome: CommandOutcome) => void;
  readonly refreshRecovery?: () => void;
}

export function currentCommandConfirmation(
  currentScope: CommandExecutionScope | undefined,
  pending: Readonly<{ scope: CommandExecutionScope }> | null,
  clicked: unknown,
): boolean {
  return pending !== null && pending === clicked && pending.scope === currentScope;
}

export interface DashboardAuthority {
  readonly profileTarget?: RunHistoryTarget;
  readonly epoch: Readonly<{ client: DashboardClient; bootstrap: FrontendBootstrapWire }>;
  readonly catalog: readonly WorkflowCatalogEntry[];
  readonly now: () => string;
  readonly today: string;
  readonly day: string;
  readonly dayState: DashboardDayState;
  readonly selection: Readonly<{ route: AppRouteState; workflowId: string }>;
}


export const RUN_START_DOOR_ID = "dashboard-run-start-door";

export type DashboardTakeoverCloseFocusTargetId = typeof RUN_START_DOOR_ID | typeof SETTINGS_GEAR_ID;

type FocusDocument = Pick<Document, "activeElement" | "getElementById">;

const FOCUS_HOLDING_OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"]';

function overlayHoldsFocus(documentRoot: FocusDocument): boolean {
  return documentRoot.activeElement?.closest(FOCUS_HOLDING_OVERLAYS) != null;
}

function settlesFocus(documentRoot: FocusDocument, target: HTMLElement): boolean {
  if (overlayHoldsFocus(documentRoot)) return true;
  target.focus();
  return documentRoot.activeElement === target || overlayHoldsFocus(documentRoot);
}

export function restoreDashboardTakeoverFocus(
  documentRoot: FocusDocument,
  preferredTargetId: DashboardTakeoverCloseFocusTargetId,
  mainRegionId: string,
): void {
  const main = documentRoot.getElementById(mainRegionId);
  const returnTo = documentRoot.getElementById(preferredTargetId) ?? main;
  if (returnTo === null) {
    throw new Error(
      `cannot restore takeover focus: neither ${preferredTargetId} nor ${mainRegionId} is mounted`,
    );
  }
  if (settlesFocus(documentRoot, visibleFocusTarget(returnTo))) return;
  if (main === null) {
    throw new Error(`cannot restore takeover focus: ${returnTo.id} did not accept focus and ${mainRegionId} is not mounted`);
  }
  if (!settlesFocus(documentRoot, main)) {
    throw new Error(`cannot restore takeover focus: ${main.id} did not accept focus`);
  }
}
