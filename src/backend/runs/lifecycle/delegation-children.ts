import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import type { z } from "zod";
import { type AnyWorkflowDescriptor, workflowPlanning, workflowProjections } from "../../../workflow-kit/workflow.js";
import { ProcessEidResultsInput } from "../../../models/workflows/process-eid-results/input.js";
import { parseCanonicalInputSnapshot } from "../../../models/workflow/canonical-input.js";
import { parseRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import { valueFreeProtectedInput } from "../../../models/write-safety/protected-input.js";
import { type RunRecord } from "../../../models/run/record.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { DelegationManifestSchema, DependencyRecordSchema } from "../../../rules/workflow/dependencies.js";
import { allowsMultiChildStepOmissions, authenticateOriginalDelegationGroup } from "../../storage/sqlite/delegation-authority.js";
import { resolveInstances } from "../start/plan.js";
import { selectRunRuntime } from "../settings/run-settings.js";
import { protectedSubjectDisplay } from "../start/protected-input.js";
import { canonicalDelegationChild } from "./delegation-planning.js";
import { DependencyIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { delegatedStepOmissions } from "../../../models/workflow/step-omission.js";
import type { AdmittedLeaf } from "./delegation-admission.js";
import type { prepareInvocation } from "./delegation-invocation.js";

class DelegationTargetActiveError extends Error { readonly code = "RUN_DELEGATION_TARGET_ACTIVE"; }

type Prepared = ReturnType<typeof prepareInvocation>;
type Manifest = z.infer<typeof DelegationManifestSchema>;
type ChildContext = AdmittedLeaf & Prepared & { stepOmissions: ReturnType<typeof delegatedStepOmissions> };

function verifyProtectedMapping({ approvals, canonicalInput }: AdmittedLeaf, { input, bindings }: ReturnType<typeof canonicalDelegationChild>) {
  for (const approval of approvals) {
    if ("delegation" in approval) continue;
    const output = "gate" in approval ? approval.gate.result : approval.checkpoint.output;
    for (const binding of output.protectedBindings ?? []) {
      const sourceValue: unknown = Reflect.get(Object(output.value), binding.inputPath);
      const contains = (value: unknown): boolean => value !== null && typeof value === "object"
        ? Object.values(value).some(contains) : value === sourceValue;
      if (sourceValue !== undefined && contains(input) && (!bindings.some(candidate => canonicalJsonStringify(candidate) === canonicalJsonStringify(binding))
        || canonicalJsonStringify(Reflect.get(Object(canonicalInput), binding.inputPath)) !== canonicalJsonStringify(sourceValue))) throw new Error("delegation-protected-output-mapping-unavailable");
    }
  }
}

function createChildren(leaf: ChildContext) {
  const { target, parent, plan } = leaf;
  const inherited = inheritedInstances(target, parent);
  const resolvedInstance = resolveInstances(target, inherited);
  const checkReferences = target.workbookCheck === undefined || target.id === "person-lookup" ? []
    : (parent.input.workbookReferences ?? []).filter(bound => parseRunWorkbookReference(bound).request.typeId === target.workbookCheck?.id);
  return plan.children.map((planned, index) => createChild(leaf, planned, index, { inherited, resolvedInstance, checkReferences }));
}

function freshResultsChild({ parent, target, plan }: ChildContext) {
  const { sourceBound, continuation, dryRun, workflow } = parent.envelope;
  const source = sourceBound?.source;
  return workflow === "process-eid" && !dryRun && continuation === undefined && source?.intent === "rerun"
    && source.failureCorrection === undefined && source.gateCorrection === undefined
    && plan.edgeId === "process-eid-results" && target.id === "process-eid-results" && target.input === ProcessEidResultsInput;
}

function createChild(leaf: ChildContext, planned: ChildContext["plan"]["children"][number], index: number,
  { inherited, resolvedInstance, checkReferences }: { inherited: ReturnType<typeof inheritedInstances>; resolvedInstance: ReturnType<typeof resolveInstances>;
    checkReferences: NonNullable<RunRecord["input"]["workbookReferences"]> }) {
  const { context, target, schemaReader, reuse, repositories, invocationCommandId, lifecycle, parent, revision, stepOmissions, plan, invocation } = leaf;
  const canonical = canonicalDelegationChild(context, target, planned.input, { schemaReader });
  const { input, bindings, matchKey, canonicalItemId } = canonical;
  verifyProtectedMapping(leaf, canonical);
  if (canonicalItemId !== planned.childItemId) throw new Error("delegation-child-match-key-mismatch");
  const retained = reuse[index];
  if (retained !== undefined) {
    const child = repositories.runs.get(retained.runId);
    if (child === undefined) throw new Error("delegation-reuse-child-unavailable");
    return { dependencyId: DependencyIdSchema.parse(lifecycleCommandId("delegation-dependency", { invocationCommandId,index })),
      childRunId: child.envelope.runId, childItemId: child.envelope.itemId, canonicalInputFingerprint: planned.canonicalInputFingerprint, reuse: retained };
  }
  assertTargetAvailable(leaf, planned);
  const child = lifecycle.create({ commandId: lifecycleCommandId("delegation-child-create", { invocationCommandId, index }),
    code: target.code, workflow: target.id, matchKey, descriptorVersion: target.version, contractFingerprint: target.contractFingerprint,
    configSnapshotId: parent.envelope.configSnapshotId, configFingerprint: parent.envelope.configFingerprint, resolvedInstance,
    ...(Object.keys(inherited).length === 0 ? {} : { requestedInstance: inherited }),
    priority: parent.envelope.priority, shape: "operation-member", dryRun: parent.envelope.dryRun,
    ...(revision === undefined && !freshResultsChild(leaf) ? {} : { recovery: "restart-from-start" as const }),
    ...(parent.envelope.browserMode === undefined ? {} : { browserMode: parent.envelope.browserMode }),
    ...(parent.envelope.captureBrowserScreenshots === undefined ? {} : { captureBrowserScreenshots: parent.envelope.captureBrowserScreenshots }),
    ...(stepOmissions === undefined ? {} : { stepOmissions }),
    parent: { runId: parent.envelope.runId, edgeId: plan.edgeId, tracePrefix: parent.envelope.traceId },
    input: { raw: valueFreeProtectedInput(input, bindings), parsed: { schemaHash: invocation.target.canonicalInputSchemaHash, value: input, protectedBindings: bindings }, ingressSchemaHash: invocation.target.inputSchemaHash,
      ...(checkReferences.length === 0 ? {} : { workbookReferences: checkReferences }) },
    ...(parent.appVersion === undefined ? {} : { appVersion: parent.appVersion }), runtimeConfig: selectRunRuntime(repositories) },
  { ...protectedSubjectDisplay(bindings, () => {
    const planning = workflowPlanning(target);
    return { title: planning.title(input), subtitle: planning.subtitle(input) };
  }), actorId: LOCAL_OPERATOR_ACTOR_ID });
  if (child.envelope.itemId !== planned.childItemId) throw new Error("delegation-child-match-key-mismatch");
  const dependencyId = DependencyIdSchema.parse(lifecycleCommandId("delegation-dependency", { invocationCommandId, index }));
  return { dependencyId, childRunId: child.envelope.runId, childItemId: child.envelope.itemId, canonicalInputFingerprint: planned.canonicalInputFingerprint };
}

function inheritedInstances(target: AnyWorkflowDescriptor, parent: RunRecord) {
  const systems = workflowProjections(target).systems;
  return Object.fromEntries(Object.entries(parent.envelope.requestedInstance ?? {}).filter(([system]) => systems.includes(system)));
}

function publishManifest(leaf: ChildContext, command: Parameters<ChildContext["lifecycle"]["recordJournal"]>[1]) {
  const { revision, retainedInvocation, currentManifest, manifestId, parent, plan, invocation, dependencies, repositories, lifecycle } = leaf;
  const children = createChildren(leaf);
  const manifest = DelegationManifestSchema.parse({ ...(revision === undefined ? {} : { revision: { previousInvocationCommandId: revision.previousInvocationCommandId, previousManifestId: retainedInvocation === undefined ? currentManifest?.manifestId : currentManifest?.revision?.previousManifestId, refreshCommandId: revision.refreshCommandId, settlementCommandId: revision.settlementCommandId } }), manifestId, parentRunId: parent.envelope.runId, edgeId: plan.edgeId,
    inputSchemaHash: invocation.target.inputSchemaHash, resultSchemaHash: invocation.target.resultSchemaHash,
    cardinality: plan.cardinality, join: plan.join, policy: plan.policy, children, manifestFingerprint: plan.planFingerprint, createdAt: dependencies.clock.now().toISOString() });
  repositories.delegationManifests.insert(manifest);
  for (const child of children) repositories.dependencies.insert(DependencyRecordSchema.parse({
    dependencyId: child.dependencyId, manifestId, edgeId: plan.edgeId, parentRunId: parent.envelope.runId,
    childRunId: child.childRunId, childItemId: child.childItemId, policy: plan.policy, state: "active", version: 1,
    createdAt: manifest.createdAt, updatedAt: manifest.createdAt,
  }));
  lifecycle.recordJournal(repositories, command, { kind: "run", runId: parent.envelope.runId, appliedVersion: parent.version });
  return manifest;
}

export function admitManifest(leaf: AdmittedLeaf, prepared: Prepared) {
  const { repositories, lifecycle, target, descriptor, parent } = leaf;
  const { invocation, manifestId, plan } = prepared;
  const journal = lifecycle.inspectJournal(repositories, "delegation-invocation", invocation, { kind: "none" });
  if (journal.state === "divergent") throw new Error("delegation-replay-divergent");
  let manifest = repositories.delegationManifests.get(manifestId);
  const stepOmissions = delegatedStepOmissions(parent.envelope.stepOmissions, target.id);
  if (plan.children.length > 1 && !allowsMultiChildStepOmissions(descriptor, target, parent.envelope.stepOmissions))
    throw new RunContinuationRefusedError("delegation-typed-values-many-members");
  const childContext = { ...leaf, ...prepared, stepOmissions };
  if (journal.state === "new") {
    if (manifest !== undefined) throw new Error("delegation-manifest-orphaned");
    manifest = publishManifest(childContext, journal.command);
  } else if (manifest === undefined) throw new Error("delegation-manifest-unavailable");
  verifyManifest(childContext, manifest);
  return manifest;
}

function verifyManifest(leaf: ChildContext, manifest: Manifest) {
  const { repositories, parent, invocation, plan, target } = leaf;
  if (manifest.parentRunId !== parent.envelope.runId || manifest.edgeId !== plan.edgeId || manifest.manifestFingerprint !== plan.planFingerprint
    || manifest.inputSchemaHash !== invocation.target.inputSchemaHash || manifest.resultSchemaHash !== invocation.target.resultSchemaHash
    || manifest.cardinality !== plan.cardinality || manifest.join !== plan.join || canonicalJsonStringify(manifest.policy) !== canonicalJsonStringify(plan.policy)
    || manifest.children.length !== plan.children.length) throw new Error("delegation-manifest-binding-mismatch");
  authenticateOriginalDelegationGroup(repositories,manifest);
  const projected = Object.fromEntries(Object.entries(parent.envelope.requestedInstance ?? {}).filter(([system]) => workflowProjections(target).systems.includes(system)));
  for (const [index, entry] of manifest.children.entries()) {
    verifyMember(leaf, entry, index, projected);
  }
}

function verifyMember(leaf: ChildContext, entry: Manifest["children"][number], index: number, projected: ReturnType<typeof inheritedInstances>) {
  const { repositories, plan, context, target, schemaReader, freshPlan, invocationCommandId, parent, stepOmissions } = leaf;
  const planned = plan.children[index], child = repositories.runs.get(entry.childRunId), dependency = repositories.dependencies.get(entry.dependencyId);
  const bindings = planned === undefined ? undefined : canonicalDelegationChild(context, target, planned.input, { schemaReader, retainedLegacyIdentity: plan !== freshPlan }).bindings;
  if (planned === undefined
    || entry.dependencyId !== DependencyIdSchema.parse(lifecycleCommandId("delegation-dependency", { invocationCommandId, index }))
    || entry.childItemId !== planned.childItemId || entry.canonicalInputFingerprint !== planned.canonicalInputFingerprint
    || child === undefined || child.envelope.parent?.runId !== parent.envelope.runId || child.envelope.parent.edgeId !== plan.edgeId
    || child.envelope.parent.tracePrefix !== parent.envelope.traceId || child.envelope.workflow !== target.id || child.envelope.itemId !== planned.childItemId
    || (entry.reuse === undefined && !sameOmissions(child, stepOmissions))) throw new Error("delegation-child-binding-mismatch");
  verifyChildInput(leaf, child, planned, { projected, bindings });
  verifyDependency(leaf, planned, child, dependency);
}

function sameOmissions(child: RunRecord, stepOmissions: ChildContext["stepOmissions"]) {
  return canonicalJsonStringify(child.envelope.stepOmissions ?? null) === canonicalJsonStringify(stepOmissions ?? null);
}

function verifyDependency({ manifestId, parent, plan }: ChildContext, planned: ChildContext["plan"]["children"][number], child: RunRecord,
  dependency: ReturnType<ChildContext["repositories"]["dependencies"]["get"]>) {
  if (dependency === undefined || dependency.manifestId !== manifestId || dependency.parentRunId !== parent.envelope.runId
    || dependency.childRunId !== child.envelope.runId || dependency.childItemId !== planned.childItemId || dependency.edgeId !== plan.edgeId
    || canonicalJsonStringify(dependency.policy) !== canonicalJsonStringify(plan.policy)
    || child.lifecycle.state !== "terminal" && dependency.state !== "active") throw new Error("delegation-dependency-binding-mismatch");
}

function verifyChildInput({ target, parent, invocation, schemaReader }: ChildContext, child: RunRecord, planned: ChildContext["plan"]["children"][number],
  { projected, bindings }: { projected: ReturnType<typeof inheritedInstances>; bindings: ReturnType<typeof canonicalDelegationChild>["bindings"] | undefined }) {
  if (child.envelope.descriptorVersion !== target.version || child.envelope.contractFingerprint !== target.contractFingerprint
    || child.envelope.dryRun !== parent.envelope.dryRun || child.envelope.configSnapshotId !== parent.envelope.configSnapshotId
    || child.envelope.configFingerprint !== parent.envelope.configFingerprint || child.input.ingressSchemaHash !== invocation.target.inputSchemaHash
    || canonicalJsonStringify(child.envelope.requestedInstance ?? {}) !== canonicalJsonStringify(projected)
    || canonicalJsonStringify(child.input.parsed.protectedBindings) !== canonicalJsonStringify(bindings)
    || canonicalJsonStringify(child.envelope.resolvedInstance) !== canonicalJsonStringify(resolveInstances(target, projected))
    || canonicalJsonStringify(parseCanonicalInputSnapshot(target.canonicalInput, child.input.parsed, { owner: { kind: "run-input", id: child.envelope.runId }, source: child.input, schemaReader })) !== canonicalJsonStringify(planned.input)) throw new Error("delegation-child-binding-mismatch");
}

function assertTargetAvailable({ repositories, target }: ChildContext, planned: ChildContext["plan"]["children"][number]) {
  const activeChildren = repositories.runs.listByItem({ workflow: target.id, itemId: planned.childItemId }).filter(run => run.lifecycle.state !== "terminal");
  if (activeChildren.length > 0 && target.enqueue !== "allow-parallel") throw new DelegationTargetActiveError(`delegation-target-item-active: open ${target.id} run ${activeChildren[0]?.envelope.runId ?? "unknown"} blocks this item`);
}
