import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { parseCanonicalInputSnapshot } from "../../../models/workflow/canonical-input.js";
import { planDelegationFanOut } from "../../../models/workflow/delegation.js";
import { delegatedStepOmissions } from "../../../models/workflow/step-omission.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { onboardingI9CanaryMatchKey, onboardingI9CanaryNames } from "../../../models/workflows/i9-lookup/input.js";
import { deriveItemId } from "../../../rules/identity/identifiers.js";
import { ItemIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { workflowPlanning, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { ChildRunContext } from "../../runtime/execution/run-execution-contract.js";
import { hasProtectedSubject, protectedSubjectMatchKey } from "../start/protected-input.js";
import { applyStepOmissionInputs } from "../start/step-selection.js";

export function canonicalDelegationChild(context: ChildRunContext, target: AnyWorkflowDescriptor, bound: unknown, schemaReader?: EvidenceSchemaReader) {
  const input = JsonValueSchema.parse(target.canonicalInput.parse(bound));
  const parentInput = parseCanonicalInputSnapshot(context.descriptor.canonicalInput, context.run.input.parsed, { owner: { kind: "run-input", id: context.run.envelope.runId }, source: context.run.input, schemaReader });
  const retainedBindings = retainedRunProtectedBindings(context.run);
  const bindings = retainedBindings.filter(binding => input !== null && typeof input === "object"
    && !Array.isArray(input) && Object.hasOwn(input, binding.inputPath));
  for (const binding of retainedBindings) {
    const source: unknown = Reflect.get(Object(parentInput), binding.inputPath);
    const contains = (value: unknown): boolean => value !== null && typeof value === "object" ? Object.values(value).some(contains) : value === source;
    const remaining = input !== null && typeof input === "object" && !Array.isArray(input)
      ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== binding.inputPath)) : input;
    if (contains(remaining)) throw new Error("delegation-protected-input-mapping-unavailable");
    if (bindings.includes(binding) && canonicalJsonStringify(Reflect.get(Object(input), binding.inputPath)) !== canonicalJsonStringify(source)) {
      throw new Error("delegation-protected-input-mismatch");
    }
  }
  if (context.descriptor.id === "onboarding" && context.node.edgeId === "onboarding-i9-lookup" && target.id === "i9-lookup") {
    bindings.push(...onboardingI9CanaryNames(retainedBindings));
  }
  const matchKey = onboardingI9CanaryMatchKey(bindings)
    ?? (hasProtectedSubject(bindings) ? protectedSubjectMatchKey(bindings, input) : workflowPlanning(target).matchKey(input));
  return { input, bindings, matchKey, canonicalItemId: ItemIdSchema.parse(deriveItemId(target.id, matchKey)) };
}

export function planCanonicalDelegation(context: ChildRunContext, target: AnyWorkflowDescriptor, schemaReader?: EvidenceSchemaReader) {
  const { node } = context;
  const raw = node.bind(context.scope);
  const omissions = delegatedStepOmissions(context.run.envelope.stepOmissions, target.id);
  const bind = (input: unknown) => applyStepOmissionInputs(target, JsonValueSchema.parse(input), omissions);
  const bound = omissions === undefined ? raw : Array.isArray(raw) && node.cardinality === "many" ? raw.map(bind) : bind(raw);
  return planDelegationFanOut({ edgeId: node.edgeId, target: node.target, cardinality: node.cardinality, join: node.join,
    policy: node.policy, bound,
    ...(node.sourceRecordIds === undefined ? {} : { sourceRecordIds: node.sourceRecordIds(context.scope) }), deriveChildItemId: input => {
      const { canonicalItemId } = canonicalDelegationChild(context, target, input, schemaReader);
      return node.deriveChildItemId(input, Object.freeze({ canonicalItemId }));
    } });
}
