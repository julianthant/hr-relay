import { deriveIntakeEnqueuePlan } from "../../../models/intake/enqueue.js";
import type { IntakePlanManifest } from "../../../models/intake/manifest.js";
import type { IntakeProjection } from "../../../models/intake/projection.js";
import { intakeReviewBinding, resolveIntakeComparison } from "../../../models/intake/review.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { deriveItemId } from "../../../rules/identity/identifiers.js";
import { ItemIdSchema } from "../../../rules/identity/ids.js";
import { type AnyWorkflowDescriptor, workflowPlanning } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { fanOutQueuedRuns, type TargetReference } from "../lifecycle/run-fan-out.js";
import { selectNewRunIdentity } from "../settings/run-settings.js";
import { resolveInstances } from "../start/plan.js";
import { admitProtectedInput } from "../start/protected-input.js";
import { applied, type CommandApplication } from "./command-application.js";
import type { CommandKernelDependencies } from "./command-kernel.js";
import { conflict, reject } from "./command-refusal.js";
import { lifecycleRefusal } from "./run-command-context.js";
import type { IntakeLayout } from "../../../models/intake/parse.js";

type Enqueue = {
  dependencies: CommandKernelDependencies;
  repositories: AuthorityRepositories;
  request: Extract<CommandRequest, { type: "enqueue-intake-manifest" }>;
  current: NonNullable<ReturnType<AuthorityRepositories["intakeSessions"]["get"]>>;
  sessionId: string;
  now: string;
  target: TargetReference;
};
type Selection = { projection: IntakeProjection; descriptor: AnyWorkflowDescriptor; layout: IntakeLayout };

function reviewedSession({ request, sessionId, current }: Enqueue) {
  if (current.state === "enqueued") {
    reject(
      request,
      "invalid-state",
      `intake session ${sessionId} already enqueued as manifest ${String(current.intakeManifestId)}; `
      + "a manifest fans out exactly once",
    );
  }
  if (current.state !== "validated" || current.validation.state !== "validated") {
    reject(
      request,
      "invalid-state",
      `intake session ${sessionId} is ${current.state}; the pre-run rejection review is mandatory `
      + "(ref data-intake-and-edit-data §5) — validate this mapping, review what it rejects, then run",
    );
  }

  if (current.version !== request.target.expectedVersion) {
    conflict(
      request,
      current.version,
      `intake session ${sessionId} is at version ${String(current.version)}, not `
      + `${String(request.target.expectedVersion)}; the plan you reviewed has moved — reload before running`,
    );
  }
  const sourceName = current.sourceName;
  if (sourceName === undefined) {
    reject(
      request,
      "invalid-state",
      `intake session ${sessionId} retains no source file name, so its manifest could not name the file `
      + "it ran; re-upload the file to start a session that does",
    );
  }
  const reservedManifestId = current.reservedManifestId;
  if (reservedManifestId === undefined) {
    reject(
      request,
      "invalid-state",
      `intake session ${sessionId} predates reserved manifest identities and cannot enqueue without one`,
    );
  }
  return { sourceName, reservedManifestId, readAt: current.validation.readAt };
}

function reviewPlan({ request, current, now }: Enqueue, { projection, descriptor, layout }: Selection,
  { sourceName, reservedManifestId, readAt }: ReturnType<typeof reviewedSession>) {
  const planning = workflowPlanning(descriptor);
  const canonicalInputSchemaHash = deriveSchemaHash(descriptor.canonicalInput, "output");
  const plan = deriveIntakeEnqueuePlan({
    session: {
      workflow: current.workflow,
      artifact: current.artifact,
      sourceName,
      sheet: current.sheet,
      bindings: current.bindings,
      constants: current.constants,
      corrections: current.corrections,
      exclusions: current.exclusions,
      readAt,
    },
    projection,
    layout,
    manifestId: reservedManifestId,
    createdAt: now,
    workflowContractFingerprint: descriptor.contractFingerprint,
    canonicalInputSchemaHash,
    deriveItemId: (parsedInput) =>
      ItemIdSchema.parse(deriveItemId(current.workflow, planning.matchKey(parsedInput))),
  });
  if (!plan.readiness.ready) {
    const rows = plan.readiness.unresolvedRows;
    reject(
      request,
      "policy-refused",
      `${plan.readiness.message} [${plan.readiness.reason}${rows.length === 0 ? "" : `: source rows ${rows.join(", ")}`}]`,
    );
  }
  return { plan, planning, canonicalInputSchemaHash, descriptor, projection };
}

type Review = ReturnType<typeof reviewPlan>;

function requireBinding({ repositories, request, current }: Enqueue, { projection, plan }: Review) {
  const assigned = new Set([...current.bindings.map(row => row.targetFieldId), ...current.constants.map(row => row.targetFieldId)]);
  if (projection.targets.some(field => field.required && !assigned.has(field.targetFieldId))) {
    reject(request, "policy-refused", "required intake fields are not bound; review the mapping before running");
  }
  let prior: IntakePlanManifest | undefined;
  try { prior = resolveIntakeComparison(current, repositories.intakeManifests); }
  catch (error) { reject(request, "invalid-state", error instanceof Error ? error.message : String(error)); }
  if (request.payload.reviewBinding === undefined || request.payload.reviewBinding !== intakeReviewBinding(current, plan.manifest, prior)) {
    reject(request, "policy-refused", "the exact current Intake review must be confirmed; reload and review before running");
  }
}

function storeManifest({ dependencies, repositories, sessionId }: Enqueue, { plan }: Review) {
  const { configFingerprint, configSnapshotId } = selectNewRunIdentity(repositories, dependencies.configIdentity);
  const snapshot = repositories.configSnapshots.get(configSnapshotId);
  if (snapshot === undefined) {
    throw new Error(
      `intake session ${sessionId} cannot enqueue: authority holds no config snapshot ${configSnapshotId}`,
    );
  }
  if (snapshot.fingerprint !== configFingerprint) {
    throw new Error(
      `intake session ${sessionId} cannot enqueue: config snapshot ${configSnapshotId} holds fingerprint `
      + `${snapshot.fingerprint.slice(0, 12)}…, not the ${configFingerprint.slice(0, 12)}… this process resolved`,
    );
  }

  const stored = repositories.intakeManifests.insert(plan.manifest);
  if (stored.state !== "inserted") {
    throw new Error(
      `intake session ${sessionId} minted manifest id ${plan.manifest.manifestId}, which already exists; `
      + "refusing to adopt it",
    );
  }
  return { configFingerprint, configSnapshotId };
}

function fanOutRows({ request, current }: Enqueue, { plan, planning, descriptor, canonicalInputSchemaHash }: Review) {
  return plan.manifest.validRows.map((row) => {
    let admitted: ReturnType<typeof admitProtectedInput>;
    try { admitted = admitProtectedInput(descriptor, [row.parsedInput]); }
    catch (error) { reject(request, "invalid-state", error instanceof Error ? error.message : String(error)); }
    if (admitted.length !== 1) throw new Error("intake protected-input admission count mismatch");
    let canonicalInput: unknown;
    try {
      canonicalInput = planning.parseCanonicalInput(row.parsedInput);
    } catch (error) {
      throw new Error(
        `intake manifest ${plan.manifest.manifestId} source row ${String(row.sourceRow)} does not satisfy `
        + `${current.workflow}'s canonical input schema; nothing was enqueued`,
        { cause: error },
      );
    }
    return {
      itemId: row.itemId,
      title: planning.title(row.parsedInput), subtitle: planning.subtitle(row.parsedInput),
      matchKey: planning.matchKey(row.parsedInput),
      rawInput: row.parsedInput,
      parsedInput: { schemaHash: canonicalInputSchemaHash, value: canonicalInput, protectedBindings: admitted[0].bindings },
    };
});
}

function enqueueRuns(context: Enqueue, review: Review) {
  const { repositories, dependencies, current, request, now } = context;
  const { descriptor, plan } = review;
  const { configFingerprint, configSnapshotId } = storeManifest(context, review);
  return fanOutQueuedRuns(
    repositories,
    dependencies.lifecycle,
    (message, refusal) => refusal === undefined ? reject(request, "policy-refused", message) : lifecycleRefusal(request, refusal),
    {
      descriptor,
      envelope: {
        commandId: request.commandId, actorId: request.requestedBy,
        workflow: current.workflow,
        descriptorVersion: descriptor.version,
        contractFingerprint: descriptor.contractFingerprint,
        resolvedInstance: resolveInstances(descriptor, undefined),
        configFingerprint,
        configSnapshotId,

        shape: "single",
        priority: "bulk",
        dryRun: request.payload.dryRun,
        ingressSchemaHash: deriveSchemaHash(descriptor.input, "input"),
        appVersion: dependencies.appVersion,

        session: {
          sessionId: dependencies.ids.uuid(),
          origin: {
            kind: "intake-manifest",
            intakeManifestId: plan.manifest.manifestId,
            actorId: request.requestedBy,
          },
        },
      },
      planned: fanOutRows(context, review),
      now,
      origin: `intake manifest ${plan.manifest.manifestId}`,
    },
  );
}

export function enqueueManifest(context: Enqueue, select: () => Selection): CommandApplication {
  const { repositories, current, request, target, now } = context;
  const session = reviewedSession(context);
  const review = reviewPlan(context, select(), session);
  requireBinding(context, review);
  const { plan } = review;
  const fanOut = enqueueRuns(context, review);
  const updated = repositories.intakeSessions.update({
    ...current,
    state: "enqueued",
    intakeManifestId: plan.manifest.manifestId,
    updatedAt: now,
    version: current.version + 1,
  });
  return applied(
    request,
    [target, ...fanOut.affectedTargets],
    [{ target, before: current.version, after: updated.version }, ...fanOut.versionChanges],
  );
}
