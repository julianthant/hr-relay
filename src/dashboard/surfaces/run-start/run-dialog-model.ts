import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { RerunWarningWire } from "../../../models/dashboard/rerun-warning.js";
import type { StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import type { CommandResult, RunWorkerStartupFailure } from "../../../rules/commands/commands.js";
import type { CommandOutcome } from "../../app/commands/command-executor.js";
import type { CommandAttemptView } from "../../app/commands/command-outcome.js";
import type { StartPlanResponse } from "../../client/commands/start-commands.js";
import type { LaunchFinalCommand } from "./run-launch-readback.js";
import type { RerunLaunchSource } from "./run-launch-model.js";

export type RunStartStage = "Input" | "Steps" | "Start";

export type RunDialogState = Readonly<{
  nextRequest: number;
  stage: RunStartStage;
  source: LaunchSource;
  shown?: Planned;
  problem?: string | { activeEntry: number } | { checks: true };
  checksRevision?: number;
  warningsFor?: string;
  prepared?: LaunchFinalCommand;
  sent?: readonly SentStart[];
  unattended?: "waiting" | "started";
  detached: readonly DetachedRequest[];
  activity: LaunchActivity;
}>;

export type SentStart = Readonly<{ command: LaunchFinalCommand; items: readonly string[] }>;

export type LaunchSource =
  | { readonly kind: "start" }
  | { readonly kind: "rerun"; readonly request: RerunLaunchSource; readonly load: RerunLoad };
export type RerunLoad =
  | { readonly state: "loading"; readonly request: number }
  | { readonly state: "failed"; readonly message: string; readonly retryable: boolean; readonly expired?: true }
  | { readonly state: "ready"; readonly snapshot: RerunValuesSnapshot;
      readonly warning?: RerunWarningWire;
      readonly warningFor?: string; readonly acknowledgment?: string };

export type LaunchActivity =
  | { readonly kind: "idle" }
  | { readonly kind: "planning"; readonly request: number; readonly for: string }
  | { readonly kind: "checking-warnings"; readonly request: number; readonly for: string;
      readonly acknowledgmentAtDispatch?: string }
  | { readonly kind: "submitting"; readonly request: number; readonly for: string; readonly command: LaunchFinalCommand;
      readonly expiryRequest: StartPlanRequest; readonly plannedCount: number; readonly unanswered?: boolean }
  | { readonly kind: "replanning"; readonly request: number; readonly for: string; readonly planRequest: StartPlanRequest };

export type DetachedRequest = Exclude<LaunchActivity, { kind: "idle" }>;

export type Planned = Readonly<{
  for: string;
  plan: StartPlanResponse;
  request: StartPlanRequest;
  expired: boolean;
}>;

export type LaunchGates = Readonly<{
  next: RunStartStage | null;
  inputBlocked: boolean;
  stepsBlocked: boolean;
  optionsBlocked: boolean;
  rerunInputBlocked: boolean;
  checksBlocked: boolean;
  referencesUnavailable: boolean;
  omissionMismatch: boolean;
  plannedCount: number;
  path?: readonly RunStartStage[];
  dryRun?: boolean;
}>;

export type AuthorityCheck = { readonly state: "ok" } | { readonly state: "replaced" };
export type RunDialogEvent =
  | { type: "open"; rerun?: RerunLaunchSource; unattended?: boolean }
  | { type: "attend" }
  | { type: "source-loaded"; request: number; snapshot: RerunValuesSnapshot }
  | { type: "source-failed"; request: number; message: string; retryable: boolean }
  | { type: "retry-source" }
  | { type: "pick-workflow" }
  | { type: "draft-changed" }
  | { type: "go-to"; stage: RunStartStage; path?: readonly RunStartStage[] }
  | { type: "continue"; gates: LaunchGates }
  | { type: "plan-settled"; request: number; plan: StartPlanResponse; planRequest: StartPlanRequest }
  | { type: "plan-failed"; request: number; message: string; code?: string | undefined }
  | { type: "warnings-settled"; request: number; warning: RerunWarningWire }
  | { type: "warnings-failed"; request: number; message: string }
  | { type: "start"; gates: LaunchGates; authority: AuthorityCheck; planRequest: () => StartPlanRequest;
      prepare: (plan: StartPlanResponse) => LaunchFinalCommand }
  | { type: "submit-settled"; request: number; view: CommandAttemptView; reply?: CommandResult }
  | { type: "submit-unanswered"; request: number; waiting: boolean }
  | { type: "submit-threw"; request: number; message: string }
  | { type: "binding-changed"; sameOperator: boolean }
  | { type: "close" };

export type RunDialogRefusal = "superseded" | "busy" | "blocked" | "not-here";
export type RunDialogStep =
  | { readonly next: RunDialogState; readonly effects: readonly RunDialogEffect[] }
  | { readonly refused: RunDialogRefusal };
export type RunDialogEffect =
  | { kind: "load-source"; request: number }
  | { kind: "request-plan"; request: number; planRequest: StartPlanRequest }
  | { kind: "submit"; request: number; command: LaunchFinalCommand; plan: StartPlanResponse; earlier?: readonly LaunchFinalCommand[] }
  | { kind: "feedback" }
  | { kind: "applied"; workflowId: string; count: number; runId?: string; workerStartup?: RunWorkerStartupFailure }
  | { kind: "close-dialog" }
  | { kind: "check-warnings"; request: number }
  | { kind: "auto-start" };

export type RunDialogEffects = Readonly<{
  loadSource: (source: RerunLaunchSource, wanted: () => boolean) => Promise<RerunValuesSnapshot>;
  restoreSource: (snapshot: RerunValuesSnapshot) => void;
  requestPlan: (planRequest: StartPlanRequest) => Promise<StartPlanResponse>;
  submit: (start: Extract<RunDialogEffect, { kind: "submit" }>, wanted: () => boolean, unanswered: (waiting: boolean) => void) => Promise<CommandOutcome>;
  feedback: (outcome: CommandOutcome) => void;
  applied: (workflowId: string, count: number, workerStartup?: RunWorkerStartupFailure, runId?: string) => void;
  closeDialog: () => void;
  checkWarnings: () => Promise<RerunWarningWire>;
  autoStart: () => void;
}>;
