import { z } from "zod";
import { auditRuntimeEnvironmentInventory } from "./runtime-environment.js";
import { SECRET_SPECS, SecretNameSchema } from "../config/secrets.js";
import { PreflightScenarioIdSchema } from "../trust/preflight-scenarios.js";
import { RuntimeCapabilitySchema } from "../preflight/preflight-contract.js";
import { auditPreflightSemanticRegistry } from "../../rules/preflight/preflight-semantics.js";
import { GeocoderProviderIdSchema } from "../providers/providers.js";

import { RuntimeDependencyIdSchema } from "./runtime-specs.js";
import { RuntimeDependencyRegistrySchema } from "./dependency-registry.js";
import { auditConsumers, auditFeatures, auditProviders, auditSystems } from "./dependency-coverage.js";
export { PreflightCheckIdSchema, RuntimeCapabilitySchema, type PreflightCheckId, type RuntimeCapability } from "../preflight/preflight-contract.js";

export { PreflightScenarioIdSchema } from "../trust/preflight-scenarios.js";

export {
  RuntimeDependencyIdSchema, RuntimeConsumerIdSchema, RuntimeConsumerSpecSchema, RUNTIME_CONSUMERS,
  SystemRuntimeSpecSchema, SYSTEM_RUNTIME_SPECS, ProviderAdapterSpecSchema, PROVIDER_ADAPTER_SPECS,
  LocalProviderAdapterSpecSchema, LOCAL_PROVIDER_ADAPTER_SPECS, FeatureRuntimeSpecSchema, FEATURE_RUNTIME_SPECS,
} from "./runtime-specs.js";
export {
  RuntimeDependencySpecSchema,
  RUNTIME_DEPENDENCIES,
  PreflightCheckSpecSchema,
  PREFLIGHT_CHECKS,
  RuntimeDependencyRegistrySchema,
  RUNTIME_DEPENDENCY_REGISTRY,
} from "./dependency-registry.js";
export type RuntimeDependencyId = z.infer<typeof RuntimeDependencyIdSchema>;
export type PreflightScenarioId = z.infer<typeof PreflightScenarioIdSchema>;

type Registry = z.infer<typeof RuntimeDependencyRegistrySchema>;

function duplicateValues(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  return [...new Set(values.filter((value) => {
    if (seen.has(value)) return true;
    seen.add(value);
    return false;
  }))];
}

export function auditRuntimeDependencyCoverage(input: unknown): readonly string[] {
  const parsed = RuntimeDependencyRegistrySchema.safeParse(input);
  if (!parsed.success) return ["runtime dependency registry failed strict parsing"];
  const registry = parsed.data;
  const violations: string[] = [];
  violations.push(...auditPreflightSemanticRegistry({
    checks: registry.checks,
    dependencies: registry.dependencies,
    features: registry.features,
    providers: registry.providers,
  }));
  violations.push(...auditRuntimeEnvironmentInventory(registry.environment));
  const unique = (values: readonly string[], label: string): void => {
    const duplicates = duplicateValues(values);
    if (duplicates.length > 0) violations.push(`${label} contains duplicates: ${duplicates.join(", ")}`);
  };
  unique(registry.systems.map(({ system }) => system), "systems");
  unique(registry.systems.map(({ configKey }) => configKey), "system config keys");
  unique(registry.providers.map(({ provider }) => provider), "providers");
  unique(registry.features.map(({ feature }) => feature), "provider-backed features");
  unique(registry.dependencies.map(({ id }) => id), "dependencies");
  unique(registry.checks.map(({ id }) => id), "checks");
  unique(registry.consumers.map(({ id }) => id), "consumers");
  unique(registry.scenarios, "scenarios");

  const registeredConsumers = new Set(registry.consumers.map(({ id }) => id));
  const registeredScenarioIds = new Set<string>(registry.scenarios);
  const audit = { registry, violations, unique };
  auditConsumers(audit, registeredConsumers);
  auditSystems(audit);
  auditProviders(audit);
  auditFeatures(audit);
  const dependencies = new Map(registry.dependencies.map((dependency) => [dependency.id, dependency]));
  const checks = new Map(registry.checks.map((check) => [check.id, check]));
  const links = { ...audit, registeredConsumers, registeredScenarioIds, dependencies, checks };
  auditDependencies(links);
  auditChecks(links);
  auditOwnership(links);
  return violations;
}

type Links = {
  registry: Registry;
  violations: string[];
  unique: (values: readonly string[], label: string) => void;
  registeredConsumers: ReadonlySet<Registry["consumers"][number]["id"]>;
  registeredScenarioIds: ReadonlySet<string>;
  dependencies: ReadonlyMap<Registry["dependencies"][number]["id"], Registry["dependencies"][number]>;
  checks: ReadonlyMap<Registry["checks"][number]["id"], Registry["checks"][number]>;
};

function auditDependencies({ registry, violations, unique, dependencies, checks, registeredConsumers, registeredScenarioIds }: Links): void {
  for (const system of registry.systems) {
    const credentialDependencyId = system.credential === "ucpath-sso" ? "secret.ucpath-sso" : "secret.sharepoint-roster";
    const credentialDependency = dependencies.get(RuntimeDependencyIdSchema.parse(credentialDependencyId));
    for (const instance of ["prod"] as const) {
      const capability = RuntimeCapabilitySchema.parse(`system.${system.system}.${instance}`);
      if (!credentialDependency?.capabilities.includes(capability)) {
        violations.push(`system ${system.system} ${instance} capability is not covered by credential dependency ${credentialDependencyId}`);
      }
    }
  }
  for (const dependency of registry.dependencies) {
    unique(dependency.capabilities, `dependency ${dependency.id} capabilities`);
    unique(dependency.secretNames ?? [], `dependency ${dependency.id} secret names`);
    if (!registeredConsumers.has(dependency.consumer)) violations.push(`dependency ${dependency.id} names missing consumer ${dependency.consumer}`);
    const check = checks.get(dependency.check);
    if (check === undefined) {
      violations.push(`dependency ${dependency.id} names missing check ${dependency.check}`);
      continue;
    }
    if (!check.dependencies.includes(dependency.id)) violations.push(`check ${check.id} omits dependency ${dependency.id}`);
    if (!check.scenarios.includes(dependency.scenario)) {
      violations.push(`check ${check.id} omits dependency scenario ${dependency.scenario}`);
    }
    if (!registeredScenarioIds.has(dependency.scenario)) {
      violations.push(`dependency ${dependency.id} names unregistered scenario ${dependency.scenario}`);
    }
    for (const capability of dependency.capabilities) {
      if (!check.capabilities.includes(capability)) {
        violations.push(`dependency ${dependency.id} capability ${capability} is not consumed by primary check ${check.id}`);
      }
    }
  }
}

function auditChecks({ registry, violations, unique, dependencies, registeredConsumers, registeredScenarioIds }: Links): void {
  for (const check of registry.checks) {
    unique(check.dependencies, `check ${check.id} dependencies`);
    unique(check.capabilities, `check ${check.id} capabilities`);
    unique(check.scenarios, `check ${check.id} scenarios`);
    if (!registeredConsumers.has(check.consumer)) violations.push(`check ${check.id} names missing consumer ${check.consumer}`);
    if (!check.dependencies.some((id) => dependencies.get(id)?.consumer === check.consumer)) {
      violations.push(`check ${check.id} consumer ${check.consumer} is not justified by a dependency`);
    }
    for (const scenario of check.scenarios) {
      if (!registeredScenarioIds.has(scenario)) violations.push(`check ${check.id} names unregistered scenario ${scenario}`);
    }
    for (const id of check.dependencies) {
      if (!dependencies.has(id)) violations.push(`check ${check.id} names missing dependency ${id}`);
    }
    for (const capability of check.capabilities) {
      if (!check.dependencies.some((id) => dependencies.get(id)?.capabilities.includes(capability))) {
        violations.push(`check ${check.id} capability ${capability} has no justified dependency relationship`);
      }
    }
    const expectedSeverity = check.dependencies.some((id) => dependencies.get(id)?.requirement === "blocking")
      ? "error"
      : "warning";
    if (check.severity !== expectedSeverity) {
      violations.push(`check ${check.id} severity ${check.severity} contradicts ${expectedSeverity} dependency requirements`);
    }
  }
  for (const capability of RuntimeCapabilitySchema.options) {
    if (!registry.checks.some(({ capabilities }) => capabilities.includes(capability))) {
      violations.push(`runtime capability ${capability} has no registered preflight check`);
    }
  }
}

function auditOwnership({ registry, violations, unique, dependencies }: Links): void {
  const secretDependencyByName = {
    ucpathUserId: "secret.ucpath-sso",
    ucpathPassword: "secret.ucpath-sso",
    sharepointOnboardingRosterUrl: "secret.sharepoint-roster",
  } as const satisfies Record<z.infer<typeof SecretNameSchema>, string>;
  const referencedSecretNames = registry.dependencies.flatMap(({ secretNames }) => secretNames ?? []);
  unique(referencedSecretNames, "runtime secret-name references");
  for (const secret of SECRET_SPECS) {
    if (!referencedSecretNames.includes(secret.name)) violations.push(`secret ${secret.name} has no runtime dependency consumer`);
    const owner = secretDependencyByName[secret.name];
    if (!dependencies.get(RuntimeDependencyIdSchema.parse(owner))?.secretNames?.includes(secret.name)) {
      violations.push(`secret ${secret.name} is not owned by dependency ${owner}`);
    }
  }
  for (const dependency of registry.dependencies) {
    for (const secret of dependency.secretNames ?? []) {
      if (secretDependencyByName[secret] !== dependency.id) {
        violations.push(`dependency ${dependency.id} cannot own secret ${secret}`);
      }
    }
  }
  const providersById = new Map(registry.providers.map((provider) => [provider.provider, provider]));
  for (const dependency of registry.dependencies.filter(({ id }) => id.startsWith("provider."))) {
    const provider = dependency.id.slice("provider.".length);
    const parsedProvider = GeocoderProviderIdSchema.safeParse(provider);
    if (!parsedProvider.success) {
      violations.push(`provider dependency ${dependency.id} has no closed provider id`);
    } else if (!providersById.has(parsedProvider.data)) {
      violations.push(`provider dependency ${dependency.id} has no adapter`);
    }
  }
}
