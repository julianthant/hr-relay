import type { z } from "zod";
import type { RunExistence, RunRecordRefusal } from "../../../models/config/authority.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import type { RunClaimToken } from "../../../models/run/worker.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import {
  CanonicalTerminalizeRequestSchema,
  type CanonicalCancellationTerminalizeRequestSchema,
  type CanonicalFailureTerminalizeRequestSchema,
  type CanonicalSuccessTerminalizeRequestSchema,
} from "../../storage/sqlite/run-store-contracts.js";
import { journalRun, refused } from "./run-lifecycle-outcome.js";
import type { RunMutationOutcome, RunRecordOperationPort, RunRecordServiceDependencies } from "./run-record-service.js";

type TerminalizationDependencies = Pick<RunRecordServiceDependencies, "clock"> & {
  readonly database: Pick<AuthorityDatabase, "withAuthorityTransaction">;
};
type TerminalizationPort = Pick<RunRecordOperationPort, "ownerLostRefusal" | "read" | "inspectJournal" | "recordJournal"
  | "replayRun" | "transitionRun" | "terminalizeFailure" | "terminalizeSuccess">;

export function terminalize(
  dependencies: TerminalizationDependencies,
  port: TerminalizationPort,
  { input, descriptor, factoryAuthorization }: { input: unknown; descriptor: AnyWorkflowDescriptor | undefined; factoryAuthorization?: object },
): RunMutationOutcome {
  const request = CanonicalTerminalizeRequestSchema.parse(input);
  if (request.kind === "cancelled") return terminalizeCancellation(dependencies, port, request);
  try {
    return request.kind === "failure"
      ? terminalizeFailure(dependencies, port, { commandId: request.commandId, terminal: request.terminal }, descriptor)
      : terminalizeSuccess(dependencies, port, { commandId: request.commandId, terminal: request.terminal }, factoryAuthorization);
  } catch (error) { throw port.ownerLostRefusal(error); }
}

function terminalizeCancellation(
  dependencies: TerminalizationDependencies,
  port: TerminalizationPort,
  request: z.infer<typeof CanonicalCancellationTerminalizeRequestSchema>,
): RunMutationOutcome {
  return dependencies.database.withAuthorityTransaction((repositories) => {
    const journal = port.inspectJournal(repositories, "terminalize", request, {
      kind: "terminal", expectedVersion: request.expectedVersion,
      workerId: request.claim.workerId, claimGeneration: request.claim.claimGeneration,
    });
    if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
    if (journal.state === "replay") return port.replayRun(journal.result);
    const outcome = cancelClaim(dependencies, port, repositories, request);
    if (outcome.state === "applied") {
      port.recordJournal(repositories, journal.command, journalRun(outcome.run));
    }
    return outcome;
  });
}

export function cancelClaim(
  dependencies: Pick<TerminalizationDependencies, "clock">,
  port: Pick<RunRecordOperationPort, "ownerLostRefusal" | "read" | "transitionRun">,
  repositories: AuthorityRepositories,
  request: z.infer<typeof CanonicalCancellationTerminalizeRequestSchema>,
): Readonly<{ state: "applied"; run: RunRecord }> | Extract<RunMutationOutcome, { state: "refused" }> {
  const run = requireTerminalClaim(port, port.read(request.runId), request.claim);
  if (run.version !== request.expectedVersion) return refused({ reason: "lost" });
  if (run.cancelRequested !== true
    || !["claimed", "validating", "running"].includes(run.lifecycle.state)
    || repositories.writeIntents.listByRun(request.runId).some(intent => intent.status === "parked")
    || repositories.writeIntents.listAttemptingByItem({ workflowId: run.envelope.workflow,
      itemId: run.envelope.itemId }).length > 0) {
    return refused({ reason: "illegal-transition", from: run.lifecycle.state, to: "terminal",
      message: "cancellation requires admitted intent outside an unfinished write" });
  }
  const dependencyRefusal = terminalDependencyRefusal(repositories, request.runId, "cancel", dependencies.clock.now().toISOString());
  if (dependencyRefusal !== undefined) return refused(dependencyRefusal);
  const outcome = port.transitionRun(repositories, { runId: request.runId, expectedVersion: request.expectedVersion,
    claim: request.claim, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: request.endedAt,
      ...(run.cancelSummary !== undefined && { errorSummary: run.cancelSummary }) },
    now: dependencies.clock.now().toISOString() });
  if (outcome.state !== "applied") return refused({ reason: "lost" });
  return { state: "applied", run: outcome.run };
}

function terminalizeFailure(
  dependencies: TerminalizationDependencies,
  port: TerminalizationPort,
  request: z.infer<typeof CanonicalFailureTerminalizeRequestSchema>,
  descriptor: AnyWorkflowDescriptor | undefined,
): RunMutationOutcome {
  const { authorization } = request.terminal;
  return dependencies.database.withAuthorityTransaction((repositories): RunMutationOutcome => {
    const journal = port.inspectJournal(repositories, "terminalize", request, {
      kind: "terminal",
      expectedVersion: authorization.expectedVersion,
      workerId: authorization.claim.workerId,
      claimGeneration: authorization.claim.claimGeneration,
    });
    if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
    if (journal.state === "replay") return replayTerminalization(port, repositories, journal, "failed");
    const run = requireTerminalClaim(port, port.read(authorization.runId), authorization.claim);
    if (run.version !== authorization.expectedVersion) return refused({ reason: "lost" });
    if (!["claimed", "validating", "running"].includes(run.lifecycle.state)) {
      return refused({
        reason: "illegal-transition",
        from: run.lifecycle.state,
        to: "terminal",
        message: "only a claim-holding run may settle failed",
      });
    }
    if (run.cancelRequested === true) {
      return refused({ reason: "illegal-transition", from: run.lifecycle.state, to: "terminal",
        message: "an admitted cancellation must settle cancelled" });
    }
    const dependencyRefusal = terminalDependencyRefusal(repositories, authorization.runId, "join", dependencies.clock.now().toISOString());
    if (dependencyRefusal !== undefined) return refused(dependencyRefusal);
    const report = port.terminalizeFailure(descriptor, request.terminal);
    port.recordJournal(repositories, journal.command, journalRun(report.run));
    return { state: report.state === "replayed" ? "applied-already" : "applied", run: report.run };
  });
}

function terminalizeSuccess(
  dependencies: TerminalizationDependencies,
  port: TerminalizationPort,
  request: z.infer<typeof CanonicalSuccessTerminalizeRequestSchema>,
  factoryAuthorization?: object,
): RunMutationOutcome {
  const { authorization } = request.terminal;
  return dependencies.database.withAuthorityTransaction((repositories): RunMutationOutcome => {
    const journal = port.inspectJournal(repositories, "terminalize", request, {
      kind: "terminal",
      expectedVersion: authorization.expectedVersion,
      workerId: authorization.claim.workerId,
      claimGeneration: authorization.claim.claimGeneration,
    });
    if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
    if (journal.state === "replay") return replayTerminalization(port, repositories, journal, "done");
    const run = requireTerminalClaim(port, port.read(authorization.runId), authorization.claim);
    if (run.version !== authorization.expectedVersion) return refused({ reason: "lost" });
    if (run.lifecycle.state !== "running") {
      return refused({
        reason: "illegal-transition",
        from: run.lifecycle.state,
        to: "terminal",
        message: "only a running run may settle done",
      });
    }
    if (run.cancelRequested === true) {
      return refused({ reason: "illegal-transition", from: run.lifecycle.state, to: "terminal",
        message: "an admitted cancellation must settle cancelled" });
    }
    const dependencyRefusal = terminalDependencyRefusal(repositories, authorization.runId, "join", dependencies.clock.now().toISOString());
    if (dependencyRefusal !== undefined) return refused(dependencyRefusal);
    const report = port.terminalizeSuccess(request.terminal, factoryAuthorization);
    port.recordJournal(repositories, journal.command, journalRun(report.run));
    return { state: report.state === "replayed" ? "applied-already" : "applied", run: report.run };
  });
}

function replayTerminalization(
  port: Pick<TerminalizationPort, "read" | "replayRun">,
  repositories: AuthorityRepositories,
  journal: Extract<ReturnType<RunRecordOperationPort["inspectJournal"]>, { state: "replay" }>,
  expectedKind: "failed" | "done",
): RunMutationOutcome {
  if (journal.result.kind !== "run" || journal.command.fence.kind !== "terminal") {
    throw new Error("terminalize replay does not carry a run result and terminal fence");
  }
  const existence = port.read(journal.result.runId);
  if (existence.state !== "present") return port.replayRun(journal.result);
  const { run } = existence;
  const settlement = repositories.runResults.getSettlement(journal.result.runId,journal.result.appliedVersion);
  const authorization = settlement?.run.completion;
  const missingFailure = () => expectedKind === "failed" && (authorization?.kind !== "failed" || repositories.failures.get(authorization.failureId) === undefined);
  if (journal.result.appliedVersion !== journal.command.fence.expectedVersion + 1
    || run.version < journal.result.appliedVersion || settlement === undefined
    || settlement.run.lifecycle.state !== "terminal" || authorization === undefined
    || authorization.kind !== expectedKind
    || authorization.expectedVersion !== journal.command.fence.expectedVersion
    || authorization.claim.workerId !== journal.command.fence.workerId
    || authorization.claim.claimGeneration !== journal.command.fence.claimGeneration
    || missingFailure()) {
    throw new Error(`terminalize replay for ${journal.result.runId} does not match its composite authority`);
  }
  return { state: "applied-already", run };
}

function requireTerminalClaim(port: Pick<RunRecordOperationPort, "ownerLostRefusal">, existence: RunExistence, claim: RunClaimToken): RunRecord {
  const run = existence.state === "present" ? existence.run : undefined;
  const held = run === undefined ? undefined : runClaim(run);
  if (run === undefined || held?.workerId !== claim.workerId || held.claimGeneration !== claim.claimGeneration) {
    throw port.ownerLostRefusal(new WorkerControlRefusal("worker-execution-lost"));
  }
  return run;
}

export function terminalDependencyRefusal(repositories: AuthorityRepositories, rootRunId: string, intent: "join" | "cancel", now: string): RunRecordRefusal | undefined {
  repositories.dependencies.reconcile(rootRunId, now);
  const readiness = repositories.dependencies.readiness(rootRunId, intent);
  if (readiness.state === "ready") return undefined;
  return readiness.state === "blocked" ? { reason: "policy-refused" }
    : { reason: "tree-non-terminal", runId: RunIdSchema.parse(readiness.childRunId) };
}
