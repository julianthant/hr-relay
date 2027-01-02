import { consumeLaunchFailure } from "../launch-failure-transition.js";
import { z } from "zod";
import { RunRecordSchema, runClaim, type RunRecord } from "../../../../models/run/record.js";
import { RunClaimTokenSchema, type RunClaimToken } from "../../../../models/run/worker.js";
import { IsoInstantSchema, RunIdSchema } from "../../../../rules/identity/ids.js";
import { interruptTransition } from "../../../../rules/runs/run-interrupt.js";
import { workflowDelegationAccounting } from "../../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import {
  RunInjectPatchesRequestSchema, RunPresentationRequestSchema, RunPriorityBumpRequestSchema, RunRequeueRequestSchema, RunResumeRequestSchema,
  RunTransitionRequestSchema,
} from "../run-store-contracts.js";
import type { AuthorityConnection, AuthorityDelegationOperations, RunMutationTarget } from "./connection.js";

type RunMutationConnection = Readonly<{
  delegation: Pick<AuthorityDelegationOperations, "authenticateCancellationSource" | "authenticateDependencyGroup" | "parentRunManifests">;
  writeRows: Pick<AuthorityConnection["writeRows"], "readWrite">;
  runRows: Pick<AuthorityConnection["runRows"], "mutate">;
}>;
type Runs = AuthorityRepositories["runs"];
type Mutation = ReturnType<Runs["transition"]>;
type RunMutationRepository = Pick<Runs, "advanceRevision" | "bumpPriority" | "injectCheckpointPatches" | "requestCancellation" | "requeue"
  | "resume" | "setPause" | "transition" | "updatePresentation">;
type TargetRequest = Readonly<{ runId: string; expectedVersion: number; now: string }>;

function target(request: TargetRequest, claim: RunClaimToken | undefined): RunMutationTarget {
  return { runId: request.runId, expectedVersion: request.expectedVersion, now: request.now, claim };
}

function transition(connection: RunMutationConnection, input: unknown): Mutation {
  const request = RunTransitionRequestSchema.parse(input);
  if (request.lifecycle.state === "terminal" && request.lifecycle.launchFailure !== undefined && !consumeLaunchFailure(input)) {
    throw new Error("launch-failure-authorization-required");
  }
  if (request.lifecycle.state === "terminal"
    && (request.lifecycle.outcome === "done" || request.lifecycle.outcome === "failed")) {
    throw new Error(
      `run ${request.runId} outcome ${request.lifecycle.outcome} requires atomic terminal authority`,
    );
  }
  return connection.runRows.mutate(target(request, request.claim), current => {
    const { lifecycle, claim, now } = request;
    if (claim && current.pause?.state === "requested" && lifecycle.state === "parked-write" && current.envelope.startAt
      && renewedPark(connection, current, lifecycle)) {
      return RunRecordSchema.parse({ ...current, lifecycle, pause: { ...current.pause, state: "paused", pausedAt: now } });
    }
    if (lifecycle.state === "terminal" && lifecycle.launchFailure !== undefined) {
      if (current.lifecycle.state !== "queued" || current.version !== lifecycle.launchFailure.queuedVersion
        || current.envelope.parent !== undefined || current.envelope.startAt !== undefined) throw new Error("launch-failure-run-mismatch");
      return RunRecordSchema.parse({ ...current, lifecycle, version: current.version + 1, updatedAt: now });
    }
    return RunRecordSchema.parse({ ...current, lifecycle });
  });
}

function renewedPark(connection: RunMutationConnection, run: RunRecord, park: Extract<RunRecord["lifecycle"], { state: "parked-write" }>) {
  const { intent, attempt } = connection.writeRows.readWrite(park.writeIntentId, { generation: park.intentGeneration });
  return intent.status === "parked" && !intent.recheck && intent.runId === run.envelope.runId && attempt?.outcome.state === "parked"
    && intent.runAttempt === run.envelope.attempt && intent.bindingProof.afterPrepareSpanPath === `${run.envelope.traceId}/${run.envelope.startAt}/prepare`
    && attempt.recordedAt !== park.parkedAt;
}

function requeue(connection: RunMutationConnection, input: unknown): Mutation {
  const request = RunRequeueRequestSchema.parse(input);
  return connection.runRows.mutate(target(request, request.claim), current => RunRecordSchema.parse({
    ...current,
    lifecycle: {
      state: "queued",
      requeuedFrom: request.cause,
      ...(request.notBefore === undefined ? {} : { notBefore: request.notBefore }),
    },
  }));
}

function resume(connection: RunMutationConnection, input: unknown): Mutation {
  const request = RunResumeRequestSchema.parse(input);
  return connection.runRows.mutate(target(request, undefined), current => {
    if (current.lifecycle.state !== "parked-gate" && current.lifecycle.state !== "parked-write") {
      throw new Error(`run ${request.runId} is ${current.lifecycle.state}; only a parked run resumes`);
    }
    const { cancelRequested: _stop, cancelSummary: _summary, ...resumingWrite } = current;
    return RunRecordSchema.parse({
      ...(current.lifecycle.state === "parked-write" ? resumingWrite : current),
      envelope: { ...current.envelope, startAt: request.startAt },
      lifecycle: { state: "queued" },
    });
  });
}

function requestCancellation(connection: RunMutationConnection, input: Parameters<Runs["requestCancellation"]>[0]): Mutation {
  const { runId, expectedVersion, now, errorSummary, cancellationSource } = input;
  const request = { runId: RunIdSchema.parse(runId), expectedVersion: z.number().int().positive().parse(expectedVersion), now: IsoInstantSchema.parse(now) };
  return connection.runRows.mutate(target(request, undefined), current => {
    if (runClaim(current) === undefined) {
      if (current.lifecycle.state !== "queued" || cancellationSource === undefined
        || connection.delegation.parentRunManifests(runId).length === 0) throw new Error(`run ${runId} holds no claim for a cancel request`);
      connection.delegation.authenticateCancellationSource(current, cancellationSource);
      for (const manifest of connection.delegation.parentRunManifests(runId)) connection.delegation.authenticateDependencyGroup(manifest);
    }
    return RunRecordSchema.parse({ ...current, cancelRequested: true, ...(errorSummary !== undefined && { cancelSummary: errorSummary }) });
  });
}

function advanceRevision(connection: RunMutationConnection, input: Parameters<Runs["advanceRevision"]>[0]): Mutation {
  const request = { runId: RunIdSchema.parse(input.runId), expectedVersion: z.number().int().positive().parse(input.expectedVersion), now: IsoInstantSchema.parse(input.now) };
  return connection.runRows.mutate(target(request, undefined), current => current);
}

function updatePresentation(connection: RunMutationConnection, input: unknown): Mutation {
  const request = RunPresentationRequestSchema.parse(input);
  return connection.runRows.mutate(target(request, undefined), current => {
    const { displayName: _previous, ...rest } = current;
    return RunRecordSchema.parse(request.displayName === null ? rest : { ...rest, displayName: request.displayName });
  });
}

const RunPauseRequestSchema = z.strictObject({ runId: RunIdSchema, expectedVersion: z.number().int().positive(),
  now: IsoInstantSchema, claim: RunClaimTokenSchema.optional(),
  pause: RunRecordSchema.shape.pause, continuation: RunRecordSchema.shape.envelope.shape.continuation, acknowledge: z.boolean().optional(),
});

type RunPauseRequest = z.output<typeof RunPauseRequestSchema>;

function assertPauseRequest(request: RunPauseRequest, current: RunRecord, accountingAuthorization: object | undefined): void {
  if (accountingAuthorization !== undefined && (workflowDelegationAccounting(accountingAuthorization, current) === undefined
    || request.continuation !== undefined || request.pause !== undefined || current.pause?.state !== "paused"))
    throw new Error("delegation-accounting-resume-envelope-change-refused");
  if (request.acknowledge === true && request.claim === undefined) throw new Error("run-pause-claim-required");
}

function setPause(connection: RunMutationConnection, input: unknown, accountingAuthorization?: object): Mutation {
  const request = RunPauseRequestSchema.parse(input);
  return connection.runRows.mutate(target(request, request.claim), current => {
    assertPauseRequest(request, current, accountingAuthorization);
    const next = interruptTransition(current, { kind: request.acknowledge === true ? "acknowledge-pause" : request.pause === undefined ? "resume" : "pause" });
    if (next.state === "refused") throw new Error(`run-pause-refused: ${next.reason}`);
    if (next.interrupt !== (request.pause === undefined ? "none" : request.pause.state === "requested" ? "pause-requested" : "paused")) throw new Error(`run-pause-transition-mismatch: ${next.interrupt}`);
    const { pause: _pause, ...withoutPause } = current;
    return RunRecordSchema.parse({ ...withoutPause, ...(request.pause === undefined ? {} : { pause: request.pause }),
      ...(request.continuation === undefined ? {} : { envelope: { ...current.envelope, continuation: request.continuation } }),
      ...(request.acknowledge ? { lifecycle: { state: "queued", requeuedFrom: "recovery" } } : {}) });
  });
}

function bumpPriority(connection: RunMutationConnection, input: unknown): Mutation {
  const request = RunPriorityBumpRequestSchema.parse(input);
  return connection.runRows.mutate(target(request, undefined), current => {
    if (current.lifecycle.state !== "queued") {
      throw new Error(
        `run ${request.runId} is ${current.lifecycle.state}; only a queued run's claim order can be bumped`,
      );
    }
    return RunRecordSchema.parse({
      ...current,
      envelope: { ...current.envelope, priority: "interactive" },
    });
  });
}

function injectCheckpointPatches(connection: RunMutationConnection, input: unknown): Mutation {
  const request = RunInjectPatchesRequestSchema.parse(input);
  return connection.runRows.mutate(target(request, undefined), current => {
    if (runClaim(current) !== undefined) {
      throw new Error(
        `run ${request.runId} resumed while you were editing — your edit was not applied; `
        + "reload the current state",
      );
    }
    if (current.lifecycle.state !== "queued" && current.lifecycle.state !== "parked-gate") {
      throw new Error(
        `run ${request.runId} is ${current.lifecycle.state}; checkpoint corrections apply only `
        + "to a non-executing resumable run",
      );
    }
    const merged = new Map(
      (current.envelope.injected ?? []).map((patch) =>
        [`${String(patch.nodeId)}\0${patch.fieldPath}`, patch] as const),
    );
    for (const patch of request.patches) {
      merged.set(`${String(patch.nodeId)}\0${patch.fieldPath}`, patch);
    }
    return RunRecordSchema.parse({
      ...current,
      envelope: { ...current.envelope, injected: [...merged.values()] },
    });
  });
}

export function createRunMutationRepository(connection: RunMutationConnection): RunMutationRepository {
  const repository: RunMutationRepository = {
    transition: input => transition(connection, input),
    requeue: input => requeue(connection, input),
    resume: input => resume(connection, input),
    requestCancellation: input => requestCancellation(connection, input),
    advanceRevision: input => advanceRevision(connection, input),
    updatePresentation: input => updatePresentation(connection, input),
    setPause: (input, accountingAuthorization) => setPause(connection, input, accountingAuthorization),
    bumpPriority: input => bumpPriority(connection, input),
    injectCheckpointPatches: input => injectCheckpointPatches(connection, input),
  };
  return Object.freeze(repository);
}
