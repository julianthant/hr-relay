import { z } from "zod";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { deepFreeze } from "../validation/immutability.js";
import {
  CommandIdSchema,
  DelegationEdgeIdSchema,
  DelegationManifestIdSchema,
  DependencyIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  ItemIdSchema,
  PositiveIntSchema,
  RunIdSchema,
} from "../identity/ids.js";
import { DelegationPolicySchema, DelegationJoinSchema, DelegationCardinalitySchema } from "../../models/workflow/delegation-policy.js";

export const RefreshedRunSettlementSchema = z.strictObject({
  commandId: CommandIdSchema,
  appliedVersion: PositiveIntSchema,
});

export const DependencyRecordSchema = z.strictObject({
  dependencyId: DependencyIdSchema,
  manifestId: DelegationManifestIdSchema,
  edgeId: DelegationEdgeIdSchema,
  parentRunId: RunIdSchema,
  childRunId: RunIdSchema,
  childItemId: ItemIdSchema,
  policy: DelegationPolicySchema,
  state: z.enum(["active", "satisfied", "failed", "cancelled"]),
  settlement: RefreshedRunSettlementSchema.optional(),
  version: PositiveIntSchema,
  createdAt: IsoInstantSchema,
  updatedAt: IsoInstantSchema,
}).superRefine((record, context) => {
  if (record.parentRunId === record.childRunId) {
    context.addIssue({ code: "custom", path: ["childRunId"], message: "a run cannot depend on itself" });
  }
  if (Date.parse(record.updatedAt) < Date.parse(record.createdAt)) {
    context.addIssue({ code: "custom", path: ["updatedAt"], message: "dependency updatedAt cannot precede createdAt" });
  }
});

export const DelegationReadReuseSchema = z.strictObject({ manifestId: DelegationManifestIdSchema, dependencyId: DependencyIdSchema, runId: RunIdSchema, appliedVersion: PositiveIntSchema });

const DelegatedChildManifestEntrySchema = z.strictObject({
  reuse: DelegationReadReuseSchema.optional(),
  dependencyId: DependencyIdSchema,
  childRunId: RunIdSchema,
  childItemId: ItemIdSchema,
  canonicalInputFingerprint: FingerprintSchema,
});

export const DelegationManifestSchema = z.strictObject({
  revision: z.strictObject({ previousInvocationCommandId: CommandIdSchema, previousManifestId: DelegationManifestIdSchema, refreshCommandId: CommandIdSchema, settlementCommandId: CommandIdSchema }).optional(),
  manifestId: DelegationManifestIdSchema,
  parentRunId: RunIdSchema,
  edgeId: DelegationEdgeIdSchema,
  inputSchemaHash: FingerprintSchema,
  resultSchemaHash: FingerprintSchema,
  cardinality: DelegationCardinalitySchema,
  join: DelegationJoinSchema,
  policy: DelegationPolicySchema,
  children: z.array(DelegatedChildManifestEntrySchema),
  createdAt: IsoInstantSchema,
  manifestFingerprint: FingerprintSchema,
}).superRefine((manifest, context) => {
  for (const field of ["dependencyId", "childRunId", "childItemId"] as const) {
    const values = manifest.children.map((child) => child[field]);
    if (new Set(values).size !== values.length) {
      context.addIssue({ code: "custom", path: ["children"], message: `delegation manifest ${field} values must be unique` });
    }
  }
  if (manifest.cardinality === "one" && manifest.children.length !== 1) {
    context.addIssue({ code: "custom", path: ["children"], message: "one-cardinality manifests require exactly one child" });
  }
  if (manifest.join === "one" && manifest.cardinality !== "one") {
    context.addIssue({ code: "custom", path: ["join"], message: "join \"one\" requires cardinality \"one\"" });
  }
  if ((manifest.join === "all" || manifest.join === "all-settled") && manifest.cardinality !== "many") {
    context.addIssue({ code: "custom", path: ["join"], message: `join "${manifest.join}" requires cardinality "many"` });
  }
});

export function defineDelegationManifest(input: unknown): Readonly<DelegationManifest> {
  return deepFreeze(DelegationManifestSchema.parse(input));
}

export type DependencyRecord = z.infer<typeof DependencyRecordSchema>;
export type DelegationManifest = z.infer<typeof DelegationManifestSchema>;

export type DelegationReadiness = Readonly<{ state: "ready" }>
  | Readonly<{ state: "waiting"; childRunId: string }>
  | Readonly<{ state: "blocked"; childRunId: string; reason: "child-failed" | "manual-parent-resume" | "child-cancellation-unavailable" }>;

type JoinTerms = Pick<DelegationManifest, "join" | "policy">;

export function savedI9Group(manifest: DelegationManifest) {
  return manifest.edgeId === "i9-people" && manifest.join === "all-settled" && manifest.policy.onChildFailed === "allow-partial";
}

export function admittedJoinMatches(node: JoinTerms & { id: string; edgeId: string; target: { id: string } }, manifest: JoinTerms) {
  if (node.join === manifest.join) return canonicalJsonStringify(node.policy) === canonicalJsonStringify(manifest.policy);
  return node.id === "check-people" && node.edgeId === "i9-people" && node.target.id === "i9-check"
    && node.join === "all" && node.policy.onChildFailed === "block-parent" && manifest.join === "all-settled"
    && canonicalJsonStringify({ ...node.policy, onChildFailed: "allow-partial" }) === canonicalJsonStringify(manifest.policy);
}

export function delegationJoinDisposition(plan: Pick<DelegationManifest, "join" | "policy">, states: readonly string[]): "satisfied" | "blocked" | "failed" {
  if (plan.join === "none" || states.every(state => state === "done") || plan.join === "all-settled" || plan.policy.onChildFailed === "allow-partial") return "satisfied";
  return plan.policy.onChildFailed === "block-parent" ? "blocked" : "failed";
}

function assertMembership(manifest: DelegationManifest, children: readonly { dependency: DependencyRecord }[]) {
  if (children.length !== manifest.children.length) throw new Error("delegation-membership-mismatch");
  for (const [index, entry] of manifest.children.entries()) {
    const dependency = children[index]?.dependency;
    if (dependency === undefined || dependency.dependencyId !== entry.dependencyId || dependency.manifestId !== manifest.manifestId
      || dependency.parentRunId !== manifest.parentRunId || dependency.childRunId !== entry.childRunId || dependency.childItemId !== entry.childItemId
      || dependency.edgeId !== manifest.edgeId || canonicalJsonStringify(dependency.policy) !== canonicalJsonStringify(manifest.policy)) throw new Error("delegation-membership-mismatch");
  }
}

export function delegationReadiness(manifest: DelegationManifest, children: readonly Readonly<{
  dependency: DependencyRecord;
  attempt: "original" | "retry";
  resumed?: boolean;
}>[], intent: "join" | "cancel"): DelegationReadiness {
  assertMembership(manifest, children);
  if (intent === "cancel" ? manifest.policy.cascadeCancel === "independent" : manifest.join === "none") return { state: "ready" };
  const failed = children.find(child => child.dependency.state !== "active" && child.dependency.state !== "satisfied");
  if (intent === "join" && failed !== undefined && (savedI9Group(manifest) || delegationJoinDisposition(manifest, [failed.dependency.state]) === "blocked")) {
    return { state: "blocked", childRunId: failed.dependency.childRunId, reason: "child-failed" };
  }
  const active = children.find(child => child.dependency.state === "active");
  if (active !== undefined) return { state: "waiting", childRunId: active.dependency.childRunId };
  if (intent === "cancel") return { state: "ready" };
  const manual = children.find(child => child.attempt === "retry" && child.resumed !== true && manifest.policy.afterChildRetry === "manual-parent-resume");
  if (manual !== undefined) return { state: "blocked", childRunId: manual.dependency.childRunId, reason: "manual-parent-resume" };
  return { state: "ready" };
}
