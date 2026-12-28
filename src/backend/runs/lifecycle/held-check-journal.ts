import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { CanonicalPauseRequestSchema, CanonicalWorkerTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";

export type ParkCommand = NonNullable<ReturnType<AuthorityRepositories["lifecycleJournal"]["findRunRevision"]>>;

export function appliedLifecycleCommand(repositories: AuthorityRepositories, commandId: string, owner?: ParkCommand) {
  const command = repositories.lifecycleJournal.getCommand(commandId);
  const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
  if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.commandId !== commandId
    || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run") return undefined;
  if (String(audit.auditId) !== commandId || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) return undefined;
  const revision = owner ?? repositories.lifecycleJournal.findRunRevision(audit.result.runId, audit.result.appliedVersion);
  if (revision?.commandId !== commandId || canonicalJsonStringify(revision) !== canonicalJsonStringify(command)) return undefined;
  return { command, applied: audit.result, completedAt: audit.completedAt };
}

export type Applied = NonNullable<ReturnType<typeof appliedLifecycleCommand>>["applied"];

export function interruptEdit(repositories: AuthorityRepositories, runId: string, version: number, operation: "pause" | "resume") {
  const journal = repositories.lifecycleJournal;
  const audit = operation === "pause" ? journal.findRunPause(runId, version) : journal.findRunResume(runId, version);
  if (audit === undefined || audit.result.kind !== "run" || audit.result.appliedVersion !== version) return undefined;
  const entry = appliedLifecycleCommand(repositories, audit.request.commandId);
  if (entry === undefined || entry.command.operation !== operation || entry.command.fence.kind !== "version"
    || entry.command.fence.expectedVersion !== version - 1 || entry.applied.runId !== runId || entry.applied.terminal !== undefined
    || canonicalJsonStringify(entry.command) !== canonicalJsonStringify(audit.request)
    || canonicalJsonStringify(entry.applied) !== canonicalJsonStringify(audit.result)) return undefined;
  return matchingInterruptRequest(entry, runId, version);
}

function matchingInterruptRequest(entry: NonNullable<ReturnType<typeof appliedLifecycleCommand>>, runId: string, version: number) {
  const parsed = CanonicalPauseRequestSchema.safeParse(entry.command.request);
  if (!parsed.success || parsed.data.commandId !== entry.command.commandId || parsed.data.runId !== runId || parsed.data.expectedVersion !== version - 1) return undefined;
  return { request: parsed.data, applied: entry.applied };
}

export function sameContinuation(left: Applied["continuation"], right: Applied["continuation"]) {
  return canonicalJsonStringify(left ?? null) === canonicalJsonStringify(right ?? null);
}

export function ownsClaim(command: ParkCommand, runId: string, owner: { workerId: string; claimGeneration: number }) {
  const { workerId, claimGeneration } = owner, { fence, commandId } = command;
  if (fence.kind !== "claim" || fence.workerId !== workerId || fence.claimGeneration !== claimGeneration) return false;
  const claim = { workerId, claimGeneration };
  if (command.operation === "worker-transition") {
    const parsed = CanonicalWorkerTransitionRequestSchema.safeParse(command.request);
    return parsed.success && canonicalJsonStringify(command.request) === canonicalJsonStringify({ commandId, runId, claim, lifecycle: parsed.data.lifecycle });
  }
  return canonicalJsonStringify(command.request) === canonicalJsonStringify({ commandId, runId, claim });
}
