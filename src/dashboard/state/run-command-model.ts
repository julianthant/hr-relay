import type { StartPlanWire } from "../../models/dashboard/start-plan.js";
import type { DashboardCommandRequest } from "../../rules/commands/commands.js";
import type { CommandExecutionScope } from "../app/commands/command-executor.js";
import type { CommandAttemptView } from "../app/commands/command-outcome.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";

type RunCommandState = "pending" | "uncertain" | "refused" | "settled";

export interface RunCommandOwner {
  readonly client: DashboardClient;
  readonly runId: string;
  readonly day: string | undefined;
  readonly epoch: DashboardCommandBinding["authority"]["epoch"] | undefined;
  readonly dayRequest: object | undefined;
  readonly scope: CommandExecutionScope | undefined;
}

export interface RunCommandAttempt {
  readonly owner: RunCommandOwner;
  readonly envelope: DashboardCommandRequest;
  readonly state: RunCommandState;
  readonly replaying?: boolean;
  readonly feedback?: string;
}

interface CorrectionLaunch {
  readonly envelope: DashboardCommandRequest;
  readonly sourceVersion: number;
  readonly source: string;
  readonly plan: StartPlanWire;
}
export type CorrectionLaunches = Map<string, CorrectionLaunch>;
const correctionLaunches = new WeakMap<CommandExecutionScope, CorrectionLaunches>();

export function correctionLaunchesFor(scope: CommandExecutionScope): CorrectionLaunches {
  const held = correctionLaunches.get(scope) ?? new Map<string, CorrectionLaunch>();
  correctionLaunches.set(scope, held);
  return held;
}

export function runCommandState(view: CommandAttemptView): RunCommandState {
  switch (view.view) {
    case "pending": return "pending";
    case "landed": return "settled";
    case "unknown": return "uncertain";
    case "superseded": case "conflict": case "confirmation-required": case "rejected": case "call-refused": case "not-sent": case "bulk": return "refused";
  }
}

export function runCommandRefreshesDay(view: CommandAttemptView, type: string): boolean {
  return view.view === "landed" || (view.view === "rejected" || view.view === "call-refused")
    && (type === "resolve-workbook-row" || type === "resolve-workbook-reference-row");
}

export function commandRowRevision(envelope: DashboardCommandRequest, runId: string): number | undefined {
  const target: unknown = "target" in envelope ? envelope.target : undefined;
  if (typeof target !== "object" || target === null || !("runId" in target) || target.runId !== runId || !("expectedVersion" in target)) return undefined;
  return typeof target.expectedVersion === "number" ? target.expectedVersion : undefined;
}
