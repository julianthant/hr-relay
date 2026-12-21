import type { IntakeSessionWire } from "../../models/intake/wire.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sameAuthority } from "../app/commands/command-attempt.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import type { useIntakeCommands } from "../surfaces/intake/intake-command-model.js";
import { matchesIntakeView } from "../surfaces/intake/intake-receipt.js";

export type IntakeCommandView = ReturnType<typeof useIntakeCommands>["commandView"];
export type IntakeConflict = {
  outcome: Extract<CommandOutcome, { kind: "conflict" }>;
  version: number | undefined;
};
const confirmedConflicts = new WeakSet<CommandOutcome>();
export function retainedConflicts(view: IntakeCommandView): IntakeConflict[] {
  const { client, scope, executor } = view;
  if (scope?.client !== client || executor === undefined) return [];
  return executor.retainedAttempts().flatMap<IntakeConflict>(attempt => {
    const { outcome } = attempt;
    if (!matchesIntakeView(attempt, view) || outcome?.kind !== "conflict" || !sameAuthority(scope, attempt.scope)) return [];
    const seen = commandAttemptView(outcome);
    if (seen.view === "superseded") return [{ outcome, version: undefined }];
    return seen.view === "conflict" && seen.currentVersion !== undefined && !confirmedConflicts.has(outcome)
      ? [{ outcome, version: seen.currentVersion }] : [];
  });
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
