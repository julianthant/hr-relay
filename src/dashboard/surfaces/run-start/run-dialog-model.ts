import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { RerunWarningWire } from "../../../models/dashboard/rerun-warning.js";
import type { StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import type { CommandResult, RunWorkerStartupFailure } from "../../../rules/commands/commands.js";
import type { CommandOutcome } from "../../app/commands/command-executor.js";
import type { CommandAttemptView } from "../../app/commands/command-outcome.js";
import type { StartPlanResponse } from "../../client/commands/start-commands.js";
import type { LaunchFinalCommand, LaunchVerificationPlan } from "./run-launch-recovery.js";
import type { RerunLaunchSource } from "./run-launch-model.js";
import type { RecoveredStart } from "./run-launch-readback.js";

export type RunStartStage = "Input" | "Steps" | "Start";

export type RunDialogState = Readonly<{
  nextRequest: number;
  stage: RunStartStage;
  source: LaunchSource;
  recovery: LaunchRecovery;
  shown?: Planned;
  problem?: string;
  warningsFor?: string;
  prepared?: LaunchFinalCommand;
  unattended?: "waiting" | "started";
  detached: readonly DetachedRequest[];
  activity: LaunchActivity;
}>;

export type LaunchSource =
  | { readonly kind: "start" }
  | { readonly kind: "rerun"; readonly request: RerunLaunchSource; readonly load: RerunLoad };
export type RerunLoad =
  | { readonly state: "loading"; readonly request: number }
  | { readonly state: "failed"; readonly message: string; readonly retryable: boolean }
  | { readonly state: "ready"; readonly snapshot: RerunValuesSnapshot;
      readonly warning?: RerunWarningWire;
      readonly warningFor?: string; readonly acknowledgment?: string };

type LaunchAnswer = Exclude<CommandResult, { state: "pending" }>;
export type LaunchRecovery =
  | { readonly state: "none" }
  | { readonly state: "unreadable"; readonly message: string }
  | { readonly state: "retained"; readonly command: LaunchFinalCommand;
      readonly checkOnly?: true;
      readonly answer?: Readonly<{ reply: LaunchAnswer; for: string }> };

export type LaunchActivity =
  | { readonly kind: "idle" }
  | { readonly kind: "planning"; readonly request: number; readonly for: string }
  | { readonly kind: "checking-warnings"; readonly request: number; readonly for: string;
      readonly acknowledgmentAtDispatch?: string }
  | { readonly kind: "checking-start"; readonly request: number; readonly for: string }
  | { readonly kind: "submitting"; readonly request: number; readonly for: string; readonly command: LaunchFinalCommand;
      readonly expiryRequest?: StartPlanRequest; readonly plannedCount?: number; readonly settlementOnly?: true }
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
  modeBlocked?: boolean;
  referencesUnavailable: boolean;
  omissionMismatch: boolean;
  plannedCount: number;
  path?: readonly RunStartStage[];
  dryRun?: boolean;
}>;

export type AuthorityCheck = { readonly state: "ok" } | { readonly state: "replaced" };
export type RunDialogEvent =
  | { type: "open"; recovery: LaunchRecovery; rerun?: RerunLaunchSource; unattended?: boolean }
  | { type: "attend" }
  | { type: "source-loaded"; request: number; snapshot: RerunValuesSnapshot }
  | { type: "source-failed"; request: number; message: string; retryable: boolean }
  | { type: "retry-source" }
  | { type: "pick-workflow" }
  | { type: "draft-changed" }
  | { type: "go-to"; stage: RunStartStage; path?: readonly RunStartStage[] }
  | { type: "continue"; gates: LaunchGates }
  | { type: "plan-settled"; request: number; plan: StartPlanResponse; planRequest: StartPlanRequest }
  | { type: "plan-failed"; request: number; message: string }
  | { type: "warnings-settled"; request: number; warning: RerunWarningWire }
  | { type: "warnings-failed"; request: number; message: string }
  | { type: "start"; gates: LaunchGates; authority: AuthorityCheck; planRequest: () => StartPlanRequest;
      prepare: (plan: StartPlanResponse) => LaunchFinalCommand }
  | { type: "replay"; authority: AuthorityCheck }
  | { type: "check-start"; authority: AuthorityCheck }
  | { type: "start-checked"; request: number; opening?: RecoveredStart }
  | { type: "retained"; request: number; checkOnly?: true }
  | { type: "submit-settled"; request: number; view: CommandAttemptView; reply?: CommandResult }
  | { type: "submit-threw"; request: number; message: string }
  | { type: "binding-changed" }
  | { type: "close" };

export type RunDialogRefusal = "superseded" | "busy" | "blocked" | "not-here";
export type RunDialogStep =
  | { readonly next: RunDialogState; readonly effects: readonly RunDialogEffect[] }
  | { readonly refused: RunDialogRefusal };
export type RunDialogEffect =
  | { kind: "load-source"; request: number }
  | { kind: "request-plan"; request: number; planRequest: StartPlanRequest }
  | { kind: "retain-and-submit"; request: number; command: LaunchFinalCommand; plan?: StartPlanResponse }
  | { kind: "check-start"; request: number; command: LaunchFinalCommand }
  | { kind: "dismiss-recovery"; command: LaunchFinalCommand; beforeTransition?: true }
  | { kind: "feedback" }
  | { kind: "applied"; workflowId: string; count?: number; runId?: string; workerStartup?: RunWorkerStartupFailure }
  | { kind: "recovered"; workflowId: string; opening: RecoveredStart }
  | { kind: "close-dialog" } | { kind: "refusal-toast" }
  | { kind: "check-warnings"; request: number }
  | { kind: "auto-start" };

export type RunDialogEffects = Readonly<{
  loadSource: (source: RerunLaunchSource) => Promise<RerunValuesSnapshot>;
  restoreSource: (snapshot: RerunValuesSnapshot) => void;
  requestPlan: (planRequest: StartPlanRequest) => Promise<StartPlanResponse>;
  retain: (command: LaunchFinalCommand, plan: StartPlanResponse | undefined) => LaunchVerificationPlan | undefined;
  submit: (command: LaunchFinalCommand, verification: LaunchVerificationPlan | undefined) => Promise<CommandOutcome>;
  checkStart: (command: LaunchFinalCommand, signal: AbortSignal) => Promise<RecoveredStart | undefined>;
  recovered: (workflowId: string, opening: RecoveredStart) => void;
  dismissRecovery: (command: LaunchFinalCommand) => void;
  feedback: (outcome: CommandOutcome) => void;
  applied: (workflowId: string, count?: number, workerStartup?: RunWorkerStartupFailure, runId?: string) => void;
  closeDialog: () => void;
  refusalToast: () => void;
  checkWarnings: () => Promise<RerunWarningWire>;
  autoStart: () => void;
}>;
