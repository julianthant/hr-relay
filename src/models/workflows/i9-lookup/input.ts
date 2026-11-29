import { I9LookupInputSchema } from "../../systems/i9/read-section2-signer.js";
import { EidSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { ProtectedInputBinding } from "../../write-safety/protected-input.js";

export const I9LookupWorkflowInputSchema = I9LookupInputSchema.extend({
  verifiedEid: EidSchema.optional(),
});

export function onboardingI9CanaryNames(bindings: readonly ProtectedInputBinding[] = []) {
  const source = bindings.find(binding => binding.name === "onboardingCanaryRosterRow");
  if (source === undefined) return [];
  return (["firstName", "lastName"] as const).map(inputPath => ({
    kind: "test-data-local" as const, name: "onboardingCanaryI9Name" as const, sourceId: source.sourceId, inputPath,
  }));
}

export function onboardingI9CanaryMatchKey(bindings: readonly ProtectedInputBinding[]): string | undefined {
  const names = bindings.filter(binding => binding.name === "onboardingCanaryI9Name");
  return names.length === 0 ? undefined : `protected-input:${canonicalJsonStringify(names)}`;
}
