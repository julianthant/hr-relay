import { IntakeCommandResultWireSchema, type IntakeCommandResultWire } from "../../../models/dashboard/workbooks.js";
import { headerFingerprint } from "../../../models/intake/mapping.js";
import { resolveInspectSelection } from "../../../models/intake/parse.js";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { CommandRequest, CommandResult, DashboardCommandRequest } from "../../../rules/commands/commands.js";
import { sameScope } from "../../app/commands/command-attempt.js";
import { attemptUnresolved } from "../../app/commands/command-outcome.js";
import type { CommandExecutionScope, CommandExecutor, RetainedCommandAttempt } from "../../app/commands/command-executor.js";
import type { DashboardClient } from "../../client/index.js";

type IntakeRequest = Extract<CommandRequest, { family: "intake" }>;
export type IntakeReceipt = Extract<IntakeCommandResultWire, { state: "recorded" }>;
export type IntakeConfirmation = "applied" | "accepted";

export type IntakeAttemptView = Readonly<{ client: DashboardClient; sessionId: string; scope: CommandExecutionScope | undefined; executor: CommandExecutor | undefined }>;
export interface IntakeAttemptEvidence { readonly before: IntakeSessionWire; readonly pendingKey: string; readonly zone: string }
type ConfirmationEvidence = Readonly<{ confirmation: IntakeConfirmation; minimumVersion: number; earlier: boolean }>;
type UnseenConfirmation = ConfirmationEvidence & Readonly<{ scope: CommandExecutionScope; commandId: string }>;
const intakeEvidence = new WeakMap<CommandExecutor, Map<string, IntakeAttemptEvidence>>();
const unseen = new WeakMap<CommandExecutor, WeakMap<object, Map<string, UnseenConfirmation>>>();

export function rememberIntakeBasis(executor: CommandExecutor, commandId: string, basis: IntakeAttemptEvidence): void {
  const evidence = intakeEvidence.get(executor) ?? new Map<string, IntakeAttemptEvidence>();
  intakeEvidence.set(executor, evidence.set(commandId, basis));
}

export function intakeBasis(executor: CommandExecutor | undefined, commandId: string): IntakeAttemptEvidence | undefined {
  return executor === undefined ? undefined : intakeEvidence.get(executor)?.get(commandId);
}

export function intakeConfirmationEvidence(readback: unknown, receipt: IntakeReceipt | undefined): ConfirmationEvidence | null {
  const earlier = typeof readback === "object" && readback !== null && "earlierReceipt" in readback;
  const recorded = earlier ? IntakeCommandResultWireSchema.parse(readback.earlierReceipt) : receipt;
  if (recorded === undefined) return null;
  if (recorded.state !== "recorded") throw new Error("Earlier Intake confirmation lacks a recorded receipt");
  if (recorded.request.type === "enqueue-intake-manifest") return null;
  const version = recorded.appliedVersion ?? recorded.noOpVersion;
  return version === undefined ? null : {
    confirmation: recorded.appliedVersion === null ? "accepted" : "applied", minimumVersion: version + (earlier ? 0 : 1), earlier,
  };
}

export function keepIntakeConfirmation(
  executor: CommandExecutor, scope: CommandExecutionScope, request: IntakeRequest, evidence: ConfirmationEvidence,
): void {
  const requests = unseen.get(executor) ?? new WeakMap<object, Map<string, UnseenConfirmation>>();
  const sessions = requests.get(scope.dayRequest) ?? new Map<string, UnseenConfirmation>();
  sessions.set(request.target.intakeSessionId, { scope, commandId: request.commandId, ...evidence });
  requests.set(scope.dayRequest, sessions);
  unseen.set(executor, requests);
}

export function takeIntakeConfirmation(view: IntakeAttemptView, version: number | "conflict"): IntakeConfirmation | null {
  const { client, sessionId, scope, executor } = view;
  if (scope?.client !== client || executor === undefined) return null;
  const sessions = unseen.get(executor)?.get(scope.dayRequest);
  if (sessions === undefined) return null;
  const found = sessions.get(sessionId);
  if (found === undefined || !sameScope(scope, found.scope)) return null;
  if (version === "conflict") {
    if (!found.earlier) sessions.delete(sessionId);
    return null;
  }
  sessions.delete(sessionId);
  const attempt = executor.retainedAttempts().findLast(entry => matchesIntakeView(entry, view));
  return attempt?.request.commandId === found.commandId && attempt.outcome?.kind === "confirmed" && version >= found.minimumVersion
    ? found.confirmation : null;
}

export function matchesIntakeView(attempt: RetainedCommandAttempt, { client, sessionId }: IntakeAttemptView): boolean {
  return "family" in attempt.request && attempt.request.family === "intake" && attempt.scope.client === client
    && attempt.request.target.intakeSessionId === sessionId;
}

export function retainedIntake(view: IntakeAttemptView) {
  return view.executor?.retainedAttempts().find(attempt => matchesIntakeView(attempt, view) && attemptUnresolved(attempt));
}

export function openIntakeAttempt(view: IntakeAttemptView) {
  const attempt = retainedIntake(view);
  return Object.freeze({ ...view, openedAttempt: attempt?.state === "pending" ? attempt.request.commandId : undefined });
}

export const openSession = (session: IntakeSessionWire) => session.state === "mapping" || session.state === "validated";

function settledLayout(session: IntakeSessionWire): boolean {
  return session.headerRowIndex !== null && session.headerFingerprint === headerFingerprint(session.columns)
    && session.sheets.includes(session.sheet);
}

export function snapshotBindingsResolve(session: IntakeSessionWire): boolean {
  const { bindings, columns, targets } = session;
  if (session.headerRowIndex === null) {
    return session.sheets.includes(session.sheet) && session.headerFingerprint === null
      && columns.length === 0 && session.rowCount === 0 && bindings.length === 0;
  }
  if (!settledLayout(session) || new Set(bindings.map(binding => binding.targetFieldId)).size !== bindings.length) return false;
  return bindings.every(binding => {
    const declared = targets.filter(target => target.targetFieldId === binding.targetFieldId);
    return declared.length === 1 && declared[0].canonicalFieldId === binding.canonicalFieldId
      && columns.filter(column => column.sourceColumnId === binding.sourceColumnId).length === 1;
  });
}

function selectionIsAvailable(request: Extract<IntakeRequest, { type: "inspect-intake" }>, session: IntakeSessionWire): boolean {
  const { sheet } = resolveInspectSelection(session, request.payload);
  const { comparisonManifestId } = request.payload;
  return session.sheets.includes(sheet) && (comparisonManifestId === undefined || comparisonManifestId !== session.reservedManifestId);
}

export function snapshotAdmits(request: IntakeRequest, session: IntakeSessionWire): boolean {
  if (request.type === "inspect-intake") {
    return selectionIsAvailable(request, session);
  }
  if (!settledLayout(session)) return false;
  const declares = (field: string) => session.targets.some(target => target.targetFieldId === field);
  switch (request.type) {
    case "confirm-intake-mapping": return declares(request.payload.targetFieldId) && session.headerFingerprint === request.payload.headerFingerprint
      && session.columns.some(column => column.sourceColumnId === request.payload.sourceColumnId);
    case "correct-intake-row": return request.payload.sourceRow <= session.rowCount && declares(request.payload.field)
      && session.bindings.some(binding => binding.targetFieldId === request.payload.field);
    case "exclude-intake-row": return request.payload.sourceRow <= session.rowCount
      && session.exclusions.every(row => row.sourceRow !== request.payload.sourceRow || row.reason === request.payload.reason);
    case "validate-intake":
    case "enqueue-intake-manifest": return true;
  }
}

function evaluatedRevision({ appliedVersion, noOpVersion }: IntakeReceipt): number | undefined {
  return appliedVersion === null ? noOpVersion : appliedVersion - 1;
}

export function receiptEvaluationHolds(receipt: IntakeReceipt, request: IntakeRequest, changed: boolean): boolean {
  const revision = evaluatedRevision(receipt), submitted: number = request.target.expectedVersion;
  if (revision === undefined || (receipt.appliedVersion !== null && receipt.noOpVersion !== undefined)) return false;
  return revision === submitted ? changed === (receipt.appliedVersion !== null)
    : revision > submitted && (request.type !== "inspect-intake" || request.payload.comparisonManifestId === undefined);
}

export function retainedSnapshotHolds(receipt: IntakeReceipt, request: IntakeRequest, before: IntakeSessionWire): boolean {
  return evaluatedRevision(receipt) !== before.expectedVersion || snapshotBindingsResolve(before)
    && (request.type === "enqueue-intake-manifest" || openSession(before) && snapshotAdmits(request, before));
}

async function matchingIntakeReceipt(client: DashboardClient, request: IntakeRequest, sent: DashboardCommandRequest = request): Promise<IntakeReceipt | undefined> {
  const record = await client.intakeCommandResult(request.target.intakeSessionId, sent.commandId);
  return record.state === "recorded"
    && canonicalJsonStringify(record.request) === canonicalJsonStringify({ ...sent, requestedAt: record.request.requestedAt }) ? record : undefined;
}

export function observeIntakeReceipt(client: DashboardClient, request: IntakeRequest, keep: (receipt: IntakeReceipt | undefined) => void) {
  return async (sent: DashboardCommandRequest): Promise<CommandResult | undefined> => {
    const receipt = await matchingIntakeReceipt(client, request, sent);
    keep(receipt);
    return receipt?.result;
  };
}

export function observeIntakeSettlement(executor: CommandExecutor | undefined, commandId: string | undefined, accept: (attempt: RetainedCommandAttempt | undefined) => void) {
  if (executor === undefined || commandId === undefined) return;
  let live = true;
  void executor.whenSettled(commandId).then(() => {
    if (live) accept(executor.retainedAttempts().find(entry => entry.request.commandId === commandId));
  });
  return () => { live = false; };
}
