import { launchRefusal } from "../start/launch-modes.js";
import type { z } from "zod";
import type { RunExistence } from "../../../models/config/authority.js";
import { RunRecordSchema, type RunRecord } from "../../../models/run/record.js";
import type { DelegationPlan } from "../../../models/workflow/delegation.js";
import type { AnyWorkflowRef } from "../../../models/workflow/graph.js";
import { deriveItemId, deriveTraceId, lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import type { ChildRunBatchContext } from "../../runtime/execution/run-execution-contract.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { CanonicalCreateRunRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { runSettingsAvailable, selectNewRunIdentity } from "../settings/run-settings.js";
import { admitDelegation } from "./delegation-admission.js";
import { hasStoppedCascadeAncestor } from "./run-claim-admission.js";
import { journalRun, refused, refuseStoppedRun, requireLifecycleApplied } from "./run-lifecycle-outcome.js";
import { approvalBuildId, recordAdmission } from "./run-recovery.js";
import { RunInterrupts } from "./run-interrupts.js";
import type { CreateRunRequest, RunMutationOutcome, RunRecordOperationPort, RunQueuedPublication, RunRecordServiceDependencies, RunRecoveryOutcome } from "./run-record-service.js";

function creationMetadata(
  { sessionId, appVersion }: Pick<z.infer<typeof CanonicalCreateRunRequestSchema>, "sessionId" | "appVersion">,
) {
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(appVersion === undefined ? {} : { appVersion }),
  };
}

export abstract class RunAdmission extends RunInterrupts {
  static readonly #fixtureDatabases = new WeakSet<RunRecordServiceDependencies["database"]>();

  static registerRunFixture(database: RunRecordServiceDependencies["database"]): void {
    RunAdmission.#fixtureDatabases.add(database);
  }

  readonly #enqueue: RunRecordOperationPort["enqueue"];

  constructor(...args: ConstructorParameters<typeof RunInterrupts>) {
    super(...args);
    this.#enqueue = args[0].enqueue.bind(args[0]);
  }

  abstract requeue(input: unknown): RunRecoveryOutcome;
  abstract transition(input: unknown): RunMutationOutcome | RunExistence;

  create(input: CreateRunRequest, publication?: RunQueuedPublication): RunMutationOutcome {
    const request = CanonicalCreateRunRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      const journal = this.inspectJournal(repositories, "create", request, { kind: "none" });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      if (request.parent !== undefined) {
        const parent = this.read(request.parent.runId);
        if (parent.state !== "present" || parent.run.envelope.workflow !== request.workflow) return refused({ reason: "parent-missing" });
      }
      return this.createCanonical(request, publication);
    });
  }

  admitDelegation(context: ChildRunBatchContext, plans: readonly DelegationPlan<AnyWorkflowRef>[]) {
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      this.assertCurrentExecution({ runId: context.run.envelope.runId, claim: context.claim });
      if (hasStoppedCascadeAncestor(repositories, context.run)) {
        this.#requestStop("stop-before-delegation", context.run);
        return { state: "stop-requested" as const };
      }
      return admitDelegation(this.dependencies, context, plans, {
        create: (request, publication) => requireLifecycleApplied(this.createCanonical(request, publication, "retained")),
        inspectJournal: (repositories, operation, request, fence) => this.inspectJournal(repositories, operation, request, fence),
        recordJournal: (repositories, command, result) => this.recordJournal(repositories, command, result),
        release: request => this.requeue(request),
      });
    });
  }

  stopBeforeWrite({ runId, claim, beforeStop }: Readonly<{ runId: string; claim: ChildRunBatchContext["claim"]; beforeStop?: () => void }>): boolean {
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      const run = repositories.runs.get(runId);
      if (run === undefined) return false;
      refuseStoppedRun(run);
      if (!hasStoppedCascadeAncestor(repositories, run)) return false;
      this.assertCurrentExecution({ runId, claim });
      beforeStop?.();
      this.#requestStop("stop-before-write", run);
      return true;
    });
  }

  #requestStop(command: "stop-before-delegation" | "stop-before-write", run: RunRecord): void {
    const { envelope: { runId }, version: expectedVersion } = run;
    requireLifecycleApplied(this.transition({
      commandId: lifecycleCommandId(command, { runId, expectedVersion }), runId, expectedVersion,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: this.dependencies.clock.now().toISOString() },
    }));
  }

  private createCanonical(input: CreateRunRequest, publication?: RunQueuedPublication, configSelection: "active" | "retained" = "active"): RunMutationOutcome {
    const request = CanonicalCreateRunRequestSchema.parse(input);
    const outcome = this.dependencies.database.withAuthorityTransaction((repositories): RunMutationOutcome => {
      const journal = this.inspectJournal(repositories, "create", request, { kind: "none" });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      if (repositories.runs.admission().state !== "open") return refused({ reason: "policy-refused" });
      const refusal = this.#launchRefusal(request);
      if (refusal !== undefined) return refused({ reason: "policy-refused", message: refusal });
      if (!this.runtimeMatches(request.runtimeConfig)) return refused({ reason: "runtime-stale" });
      if (!runSettingsAvailable(repositories, request)) return refused({ reason: "runtime-stale" });
      const runId = RunIdSchema.parse(this.dependencies.ids.uuid());
      if (repositories.deletedRuns.get(runId) !== undefined) return refused({ reason: "tombstoned" });
      if (repositories.runs.get(runId) !== undefined) return refused({ reason: "identity-conflict", field: "runId" });
      const identity = this.#creationIdentity(repositories, request);
      if ("state" in identity) return identity;
      const { itemId, buildId } = identity;
      const now = this.dependencies.clock.now().toISOString();
      const { commandId, code, matchKey, runtimeConfig, input: storedInput, sessionId, appVersion, ...envelope } = request;
      void commandId;
      void matchKey;
      void runtimeConfig;
      const run = RunRecordSchema.parse({
        envelope: {
          ...(configSelection === "retained" ? envelope : selectNewRunIdentity(repositories, envelope)),
          runId, itemId, traceId: deriveTraceId(code, runId, this.dependencies.clock),
          buildId,
          attempt: repositories.runs.nextItemAttempt({ workflow: request.workflow, itemId }),
          enqueuedAt: now,
        },
        input: storedInput, lifecycle: { state: "queued" }, claimGeneration: 0,
        runNumber: repositories.runs.nextWorkflowRunNumber(request.workflow),
        ...creationMetadata({ sessionId, appVersion }),
        version: 1, createdAt: now, updatedAt: now,
      });
      this.hooks?.afterCreateReservation?.();
      this.dependencies.admitQueuedRun?.(run);
      this.#enqueue(repositories, run);
      recordAdmission(repositories, run, publication);
      this.recordJournal(repositories, journal.command, journalRun(run));
      this.dependencies.publishQueued(run, publication);
      return { state: "applied", run };
    });
    return outcome;
  }

  #launchRefusal(request: z.infer<typeof CanonicalCreateRunRequestSchema>) {
    if (this.dependencies.resolveDescriptor === undefined && RunAdmission.#fixtureDatabases.has(this.dependencies.database)) return undefined;
    const descriptor = this.dependencies.resolveDescriptor?.(request.workflow);
    if (descriptor === undefined) return "Cannot verify how this workflow can start";
    return launchRefusal(descriptor, request.dryRun, { reader: this.dependencies.inquiryReceipt, delegated: request.parent !== undefined, inputs: [request.input.parsed.value] });
  }

  #creationIdentity(repositories: AuthorityRepositories, request: z.infer<typeof CanonicalCreateRunRequestSchema>) {
    const itemId = deriveItemId(request.workflow, request.matchKey);
    let buildId = approvalBuildId(repositories, request.parent);
    if (request.retryOf !== undefined) {
      const source = this.read(request.retryOf);
      if (source.state !== "present" || source.run.envelope.workflow !== request.workflow
        || source.run.envelope.itemId !== itemId) return refused({ reason: "retry-of-missing" });
      if (request.continuation !== undefined && request.sourceBound?.source.runId === request.retryOf) {
        if (source.disposition !== "live" || source.run.version !== request.sourceBound.source.expectedVersion) return refused({ reason: "invalid-state" });
        buildId = source.run.envelope.buildId;
      }
    }
    if (request.sessionId !== undefined) {
      const session = repositories.runSessions.get(request.sessionId);
      if (session === undefined || session.workflow !== request.workflow) {
        return refused({ reason: "identity-conflict", field: "sessionId" });
      }
    }
    return { itemId, buildId };
  }
}
