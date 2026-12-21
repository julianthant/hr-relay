import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../models/intake/wire.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sameAuthority, sameScope } from "../app/commands/command-attempt.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import { intakeCheckScope, type useIntakeCommands } from "../surfaces/intake/intake-command-model.js";

export type IntakeCommandView = ReturnType<typeof useIntakeCommands>["commandView"];
export type IntakeConflict = {
  outcome: Extract<CommandOutcome, { kind: "conflict" }>;
  version: number | undefined;
};
const confirmedConflicts = new WeakSet<CommandOutcome>();
export function newestSession(session: IntakeSessionWire, other: IntakeSessionWire | undefined): IntakeSessionWire {
  return other !== undefined && other.expectedVersion > session.expectedVersion ? other : session;
}
export function retainedCheck({ client, sessionId, scope, executor }: IntakeCommandView): IntakeSessionWire | undefined {
  if (scope?.client !== client || executor === undefined) return undefined;
  let verified: IntakeSessionWire | undefined;
  for (const { request, outcome } of executor.retainedAttempts()) {
    if (!("family" in request) || request.family !== "intake" || request.target.intakeSessionId !== sessionId || outcome?.kind !== "confirmed"
      || !sameScope(intakeCheckScope(executor, request.commandId), scope)) continue;
    const { readback } = outcome;
    if (typeof readback !== "object" || readback === null || !("session" in readback)) throw new Error("Intake Check lacks session evidence");
    verified = newestSession(IntakeSessionWireSchema.parse(readback.session), verified);
  }
  return verified;
}
export function retainedConflicts({ client, sessionId, scope, executor }: IntakeCommandView): IntakeConflict[] {
  if (scope?.client !== client || executor === undefined) return [];
  return executor.retainedAttempts().flatMap<IntakeConflict>(({ request, outcome, scope: originalScope }) => {
    if (!("family" in request) || request.family !== "intake" || request.target.intakeSessionId !== sessionId) return [];
    if (outcome?.kind !== "conflict" || !sameAuthority(scope, originalScope)) return [];
    const view = commandAttemptView(outcome);
    if (view.view === "superseded") return [{ outcome, version: undefined }];
    return view.view === "conflict" && view.currentVersion !== undefined && !confirmedConflicts.has(outcome)
      ? [{ outcome, version: view.currentVersion }] : [];
  });
}
export function conflictVersion({ outcome, version }: IntakeConflict, sessionId: string): number {
  if (version !== undefined) return version;
  const { readback } = outcome;
  if (typeof readback !== "object" || readback === null || !("session" in readback)) throw new Error("Superseded Intake save lacks session evidence");
  const session = IntakeSessionWireSchema.parse(readback.session);
  if (session.intakeSessionId !== sessionId) throw new Error("Superseded Intake save returned a different session");
  return session.expectedVersion;
}
export function confirmConflicts(conflicts: readonly IntakeConflict[]): void {
  for (const { outcome } of conflicts) confirmedConflicts.add(outcome);
}
export function hasUnconfirmedConflict(view: IntakeCommandView): boolean {
  return retainedConflicts(view).some(({ outcome }) => !confirmedConflicts.has(outcome));
}

function durableFacts(session: IntakeSessionWire): unknown {
  const { workflow, artifact, sourceName = null, workbookSource = null, state, sheet, headerRowIndex, bindings, constants,
    corrections, exclusions, validation, createdAt, updatedAt, reservedManifestId = null, comparisonManifestId = null,
    intakeManifestId = null, manifest = null } = session;
  return { workflow, artifact, sourceName, workbookSource, state, sheet, headerRowIndex, bindings, constants,
    corrections, exclusions, validation: validation.state === "none" ? validation
      : { state: validation.state, validatedAt: validation.validatedAt, readAt: validation.readAt },
    createdAt, updatedAt, reservedManifestId, comparisonManifestId, intakeManifestId, manifest };
}
export function disagrees(session: IntakeSessionWire, verified: IntakeSessionWire): boolean {
  return verified.expectedVersion === session.expectedVersion && verified.intakeSessionId === session.intakeSessionId
    && canonicalJsonStringify(durableFacts(verified)) !== canonicalJsonStringify(durableFacts(session));
}
