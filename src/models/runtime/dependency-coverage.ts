import type { z } from "zod";
import { CONFIG_ROUTE_KEYS } from "../config/schema.js";
import { BrowserSystemIdSchema, ProviderCapabilityIdSchema } from "../../rules/identity/ids.js";
import { PREFLIGHT_SCENARIO_MANIFESTS } from "../trust/preflight-scenarios.js";
import { directIdentifierDisplay } from "../../rules/redaction/redaction.js";
import { GeocoderProviderIdSchema } from "../providers/providers.js";

import { RuntimeConsumerIdSchema, RuntimeDependencyIdSchema, SYSTEM_CONFIG_KEY_BY_ID, SYSTEM_CREDENTIAL_BY_ID } from "./runtime-specs.js";
import type { RuntimeDependencyRegistrySchema } from "./dependency-registry.js";

type Audit = {
  registry: z.infer<typeof RuntimeDependencyRegistrySchema>;
  violations: string[];
  unique: (values: readonly string[], label: string) => void;
};

export function auditSystems({ registry, violations, unique }: Audit): void {
  const systems = new Map(registry.systems.map((system) => [system.system, system]));
  for (const system of BrowserSystemIdSchema.options) {
    const spec = systems.get(system);
    if (spec === undefined) {
      violations.push(`system ${system} has no runtime spec`);
      continue;
    }
    const expectedConfigKey = SYSTEM_CONFIG_KEY_BY_ID[system];
    if (spec.configKey !== expectedConfigKey) {
      violations.push(`system ${system} maps to ${spec.configKey}, expected ConfigSchema urls.${expectedConfigKey}`);
    }
    const credentialId = spec.credential;
    if (credentialId !== SYSTEM_CREDENTIAL_BY_ID[system]) {
      violations.push(
        `system ${system} uses credential ${directIdentifierDisplay(credentialId)}, expected `
        + directIdentifierDisplay(SYSTEM_CREDENTIAL_BY_ID[system]),
      );
    }
    const configRoutes: readonly string[] = CONFIG_ROUTE_KEYS[expectedConfigKey];
    unique(spec.routes, `system ${system} routes`);
    for (const route of spec.routes) {
      if (!configRoutes.includes(route)) violations.push(`system ${system} names unknown ConfigSchema route ${route}`);
    }
    for (const route of configRoutes) {
      if (!spec.routes.includes(route)) violations.push(`system ${system} omits ConfigSchema route ${route}`);
    }
    if (!registry.dependencies.some(({ id }) => id === `endpoint.${system}.prod`)) {
      violations.push(`system ${system} has no prod endpoint dependency`);
    }
  }
  for (const configKey of Object.keys(CONFIG_ROUTE_KEYS)) {
    if (!registry.systems.some((system) => system.configKey === configKey)) {
      violations.push(`ConfigSchema route family ${configKey} has no system runtime consumer`);
    }
  }
}

export function auditProviders({ registry, violations, unique }: Audit): void {
  const providerCapabilities = new Set([...registry.providers.flatMap(({ capabilities }) => capabilities), ...registry.localProviders.map(({ capability }) => capability)]);
  unique(registry.localProviders.map(({ capability }) => capability), "local provider capabilities");
  for (const provider of registry.localProviders) {
    if (!registry.dependencies.some(({ id }) => id === provider.dependency)
      || !registry.checks.some(check => check.id === provider.check && check.dependencies.some(id => id === provider.dependency))) {
      violations.push(`local provider ${provider.capability} has no admitted storage dependency check`);
    }
  }
  const providersById = new Map(registry.providers.map((provider) => [provider.provider, provider]));
  for (const provider of GeocoderProviderIdSchema.options) {
    if (!providersById.has(provider)) violations.push(`provider ${provider} has no adapter or explicit target disposition`);
  }
  for (const capability of ProviderCapabilityIdSchema.options) {
    if (capability !== "ocr.extract" && !providerCapabilities.has(capability)) violations.push(`provider capability ${capability} has no adapter`);
  }
  for (const provider of registry.providers) { unique(provider.capabilities, `provider ${provider.provider} capabilities`); }
}

export function auditFeatures({ registry, violations }: Audit): void {
  for (const feature of registry.features) {
    const providers = registry.providers.filter(({ capabilities }) => capabilities.includes(feature.providerCapability));
    if (providers.length < feature.minimumHealthyProviders) {
      violations.push(`feature ${String(feature.feature)} has ${String(providers.length)} providers for ${feature.providerCapability}, needs ${String(feature.minimumHealthyProviders)}`);
    }
    const check = registry.checks.find(({ id }) => id === feature.check);
    const expectedDependencies = providers.map(({ provider }) => RuntimeDependencyIdSchema.parse(`provider.${provider}`));
    if (check !== undefined) {
      for (const dependency of expectedDependencies) {
        if (!check.dependencies.includes(dependency)) violations.push(`feature check ${check.id} omits provider dependency ${dependency}`);
      }
      for (const dependency of check.dependencies.filter((id) => id.startsWith("provider."))) {
        if (!expectedDependencies.includes(dependency)) violations.push(`feature check ${check.id} includes unrelated provider dependency ${dependency}`);
      }
    }
  }
}

export function auditConsumers({ registry, violations }: Audit, registeredConsumers: ReadonlySet<string>): void {
  for (const consumer of RuntimeConsumerIdSchema.options) {
    if (!registeredConsumers.has(consumer)) violations.push(`runtime consumer ${consumer} has no registered owner`);
  }
  const canonicalScenarios = new Set(PREFLIGHT_SCENARIO_MANIFESTS.map(({ id }) => id));
  for (const scenario of registry.scenarios) {
    if (!canonicalScenarios.has(scenario)) violations.push(`preflight scenario ${scenario} has no ScenarioManifest`);
  }
  for (const scenario of canonicalScenarios) {
    if (!registry.scenarios.includes(scenario)) violations.push(`ScenarioManifest ${scenario} is absent from the runtime registry`);
  }
}
