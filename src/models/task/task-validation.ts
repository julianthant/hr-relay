import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { BrowserSystemIdSchema, ProviderCapabilityIdSchema, ScenarioIdSchema, ServiceSystemIdSchema, TaskIdSchema } from "../../rules/identity/ids.js";
import type { TaskId } from "../../rules/identity/ids.js";
import { SecretNameSchema } from "../config/secret-names.js";
import { UNSCOPED_COMMIT_REASON_REGISTRY } from "../write-safety/unscoped-commit.js";
import { NegativeSettlementPolicySchema, probeVerdictSchema } from "../../rules/write-safety/write-safety-primitives.js";
import { assertContractBoundarySchema, assertSchemaOwnsPath } from "../validation/contract-boundary.js";
import { REVIEWED_UNVERIFIABLE_BY_PAGE_POLICY, ReadTaskReferenceSchema, WriteSafetyRuntimeSchema } from "./write-safety.js";
import type { ReadTaskReference } from "./write-safety.js";
import { FreshnessPolicySchema, ProvenancePolicySchema } from "./contract-vocabulary.js";

import type { AnyCommitTaskContract, AnyReadTaskContract, AnyPrepareTaskContract, SubjectBindingSpec, TaskEffect } from "./task-contract.js";
import { SubjectBindingSpecSchema, TaskErrorCodeSchema } from "./task-definition.js";

type RuntimeReadTaskContract = Omit<AnyReadTaskContract, "__sealed">;
type RuntimeCommitTaskContract = Omit<AnyCommitTaskContract, "__sealed">;
type RuntimeTaskContract = RuntimeReadTaskContract | RuntimeCommitTaskContract | Omit<AnyPrepareTaskContract, "__sealed">;

const EFFECT_VERBS: Readonly<Record<TaskEffect, readonly string[]>> = {
  read: ["read", "search", "list", "extract", "match", "verify"],
  prepare: ["fill", "stage"],
  commit: ["save", "submit", "upload", "create", "update", "delete"],
};

function namespaceOf(taskId: string): string {
  return taskId.slice(0, taskId.lastIndexOf("/"));
}

function taskVerb(taskId: string): string {
  return taskId.slice(taskId.lastIndexOf("/") + 1).split("-")[0] ?? "";
}

function assertReadTaskReference(referenceInput: unknown, owner: string, namespace: string): ReadTaskReference {
  const reference = ReadTaskReferenceSchema.parse(referenceInput);
  if (namespaceOf(reference.taskId) !== namespace) throw new Error(`${owner} crosses stores`);
  if (!EFFECT_VERBS.read.includes(taskVerb(reference.taskId))) {
    throw new Error(`${owner} must reference a read-effect task id`);
  }
  return reference;
}

export function assertCommon(contract: RuntimeTaskContract): void {
  const id = TaskIdSchema.parse(contract.id);
  if (contract.title.trim().length === 0) throw new Error(`${id} requires a non-empty title`);
  assertContractBoundarySchema(contract.input, `${id} input`);
  assertContractBoundarySchema(contract.output, `${id} output`);
  const parsedExample = contract.output.parse(contract.example);
  canonicalJsonStringify(parsedExample);
  const codes = contract.errorCodes.map((code) => TaskErrorCodeSchema.parse(code));
  if (new Set(codes).size !== codes.length) throw new Error(`${id} errorCodes must be unique`);
  for (const name of contract.requires ?? []) SecretNameSchema.parse(name);
  for (const capability of contract.providers ?? []) ProviderCapabilityIdSchema.parse(capability);
  for (const scenario of contract.scenarios) ScenarioIdSchema.parse(scenario);
  const subject = SubjectBindingSpecSchema.parse(contract.subject);
  const browser = assertNamespace(contract, id);
  assertSubject(contract, id, subject, browser);
  const allowedVerbs = EFFECT_VERBS[contract.effect];
  if (!allowedVerbs.includes(taskVerb(id))) {
    throw new Error(`${id} verb does not agree with effect ${contract.effect}`);
  }
}

function assertNamespace(contract: RuntimeTaskContract, id: TaskId): ReturnType<typeof BrowserSystemIdSchema.safeParse> {
  const namespace = namespaceOf(id);
  const browser = BrowserSystemIdSchema.safeParse(namespace);
  const service = ServiceSystemIdSchema.safeParse(namespace);
  if (!browser.success && !service.success && !namespace.startsWith("workflow:")) {
    throw new Error(`${id} has an unknown task-store namespace`);
  }
  if (!service.success && contract.providers !== undefined) {
    throw new Error(`${id} provider capabilities are legal only for service-store reads`);
  }
  if (contract.effect !== "read" && !browser.success) {
    throw new Error(`${id} ${contract.effect} contracts require a browser-system namespace`);
  }
  if (!namespace.startsWith("workflow:") && contract.scenarios.length === 0) {
    throw new Error(`${id} requires scenarios at its derived declaration tier`);
  }
  return browser;
}

function assertSubject(contract: RuntimeTaskContract, id: TaskId, subject: SubjectBindingSpec,
  browser: ReturnType<typeof BrowserSystemIdSchema.safeParse>): void {
  if (subject.kind !== "none") {
    if (!browser.success) throw new Error(`${id} cannot bind a browser observation outside a browser store`);
    if (!subject.observe.startsWith(`${browser.data}.`)) throw new Error(`${id} subject observation crosses systems`);
    assertSchemaOwnsPath(contract.input, subject.expected.fromInput, `${id} subject`);
    if (subject.kind === "person") {
      const expectedMatch = {
        eid: "normalized-exact-eid",
        name: "normalized-exact-name",
        "eid-and-name": "eid-and-name",
      }[subject.expected.identity];
      if (subject.match !== expectedMatch) throw new Error(`${id} subject identity and match are incompatible`);
    }
  } else {
    assertUnscopedSubject(contract.effect, id, subject);
  }
  if (contract.effect === "commit" && subject.kind !== "none"
    && subject.requiredAt !== "after-prepare-before-fence") {
    throw new Error(`${id} commit subject proof must be observed after prepare and before fence`);
  }
}

function assertUnscopedSubject(effect: TaskEffect, id: TaskId, subject: Extract<SubjectBindingSpec, { kind: "none" }>): void {
  if (effect === "commit") {
    if (subject.reason !== undefined || subject.reviewedReasonId === undefined) {
      throw new Error(`${id} unscoped commit requires a reviewed UnscopedCommitReasonId, not free text`);
    }
    if (!UNSCOPED_COMMIT_REASON_REGISTRY.some(({ id: reasonId }) => reasonId === subject.reviewedReasonId)) {
      throw new Error(`${id} references an unreviewed unscoped commit reason`);
    }
  } else if (subject.reason === undefined || subject.reviewedReasonId !== undefined) {
    throw new Error(`${id} non-commit subject.none requires a reason and cannot claim commit review`);
  }
}

export function assertRead(contract: RuntimeReadTaskContract): void {
  const freshness = FreshnessPolicySchema.parse(contract.freshness);
  const provenance = ProvenancePolicySchema.parse(contract.provenance);
  for (const rule of freshness.byField ?? []) {
    assertSchemaOwnsPath(contract.output, rule.path, `${contract.id} freshness`);
  }
  for (const rule of provenance.byField ?? []) {
    assertSchemaOwnsPath(contract.output, rule.path, `${contract.id} provenance`);
  }
}

export function assertWriteSafety(contract: RuntimeCommitTaskContract): void {
  WriteSafetyRuntimeSchema.parse(contract.writeSafety);
  const { completion, idempotency } = contract.writeSafety;
  assertContractBoundarySchema(completion.proofSchema, `${contract.id} completion proof`);
  const parsedOutput = contract.output.parse(contract.example);
  const proof = completion.proofSchema.parse(
    Reflect.apply(completion.proofFromOutput, undefined, [parsedOutput]),
  );
  const proofCanonical = canonicalJsonStringify(proof);
  const reconstructedOutput = contract.output.parse(
    Reflect.apply(completion.outputFromProof, undefined, [proof]),
  );
  if (canonicalJsonStringify(parsedOutput) !== canonicalJsonStringify(reconstructedOutput)) {
    throw new Error(`${contract.id} completion proof does not reconstruct the canonical output`);
  }
  const verdict = probeVerdictSchema(completion.proofSchema).parse({ state: "present", proof });
  if (verdict.state !== "present") throw new Error(`${contract.id} present proof verdict did not remain present`);
  const probeProof = completion.proofSchema.parse(
    Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]),
  );
  if (proofCanonical !== canonicalJsonStringify(probeProof)) {
    throw new Error(`${contract.id} present-probe proof disagrees with output proof`);
  }
  const namespace = namespaceOf(contract.id);
  assertReadTaskReference(idempotency.probe, `${contract.id} idempotency probe`, namespace);
  NegativeSettlementPolicySchema.parse(idempotency.recoveryAbsence);
  if (completion.kind !== "receipt") {
    assertReadTaskReference(completion.verify, `${contract.id} completion verifier`, namespace);
  }
  if (completion.kind === "upload-verify" && completion.unverifiableByPage !== undefined) {
    const reviewed = REVIEWED_UNVERIFIABLE_BY_PAGE_POLICY.contracts.find(({ taskId }) => taskId === contract.id);
    if (!reviewed || reviewed.reason !== completion.unverifiableByPage.reason) {
      throw new Error(`${contract.id} unverifiableByPage is not in the reviewed always-park policy`);
    }
    const attestation = completion.proofSchema.parse(
      completion.unverifiableByPage.operatorAttestationExample,
    );
    if (attestation === null || typeof attestation !== "object" || Array.isArray(attestation)
      || !Object.hasOwn(attestation, "kind") || Reflect.get(attestation, "kind") !== "operator-attestation") {
      throw new Error(`${contract.id} unverifiableByPage must exercise an operator-attestation proof arm`);
    }
    canonicalJsonStringify(attestation);
  }
}
