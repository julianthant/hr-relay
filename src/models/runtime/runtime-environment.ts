import { deepFreeze } from "../../rules/validation/immutability.js";
import { isEnvironmentFamilyMember } from "./environment-audit.js";
import { RUNTIME_ENVIRONMENT_EXACT } from "./environment-keys.js";
import { COMPUTED_ENVIRONMENT_READERS, EXACT_ENVIRONMENT_READER_OWNERS } from "./environment-readers.js";
import { RuntimeEnvironmentFamilySpecSchema, RuntimeEnvironmentRegistrySchema } from "./environment-schemas.js";

export { auditRuntimeEnvironmentInventory } from "./environment-audit.js";
export { RuntimeEnvironmentExactSpecSchema, RuntimeEnvironmentRegistrySchema } from "./environment-schemas.js";
export { COMPUTED_ENVIRONMENT_READERS, EXACT_ENVIRONMENT_READER_OWNERS, RUNTIME_ENVIRONMENT_EXACT };

export const RUNTIME_ENVIRONMENT_FAMILIES = deepFreeze(RuntimeEnvironmentFamilySpecSchema.array().parse([]));

export const RUNTIME_ENVIRONMENT_REGISTRY = deepFreeze(RuntimeEnvironmentRegistrySchema.parse({
  exact: RUNTIME_ENVIRONMENT_EXACT,
  families: RUNTIME_ENVIRONMENT_FAMILIES,
  exactReaderOwners: EXACT_ENVIRONMENT_READER_OWNERS,
  computedReaders: COMPUTED_ENVIRONMENT_READERS,
}));

export function runtimeEnvironmentFamilyForKey(key: string) {
  return RUNTIME_ENVIRONMENT_FAMILIES.find(({ prefix, maximum }) =>
    isEnvironmentFamilyMember(key, prefix, maximum)
  );
}

export function isRegisteredEnvironmentKey(key: string): boolean {
  if (RUNTIME_ENVIRONMENT_EXACT.some((spec) => spec.key === key)) return true;
  return runtimeEnvironmentFamilyForKey(key) !== undefined;
}
