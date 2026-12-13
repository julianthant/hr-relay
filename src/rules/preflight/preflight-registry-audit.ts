import {
  PREFLIGHT_CHECK_EXPECTATIONS, PREFLIGHT_FEATURE_PROVIDER_EXPANSIONS, PreflightCheckIdSchema,
  type PreflightCheckId, type RuntimeCapability,
} from "./preflight-expectations.js";

interface RuntimeCheckSemanticView {
  readonly id: PreflightCheckId;
  readonly severity: "warning" | "error";
  readonly capabilities: readonly RuntimeCapability[];
}

interface RuntimeDependencySemanticView {
  readonly check: PreflightCheckId;
  readonly requirement: "blocking" | "optional";
  readonly capabilities: readonly RuntimeCapability[];
}

interface RuntimeFeatureSemanticView {
  readonly feature: never;
  readonly check: PreflightCheckId;
  readonly minimumHealthyProviders: number;
  readonly providerCapability: string;
}

interface RuntimeProviderSemanticView {
  readonly provider: string;
  readonly capabilities: readonly string[];
}

interface PreflightSemanticRegistryView {
  readonly checks: readonly RuntimeCheckSemanticView[];
  readonly dependencies: readonly RuntimeDependencySemanticView[];
  readonly features: readonly RuntimeFeatureSemanticView[];
  readonly providers: readonly RuntimeProviderSemanticView[];
}

function sameOrderedValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function auditFeatures(registry: PreflightSemanticRegistryView, violations: string[]) {
  for (const expansion of PREFLIGHT_FEATURE_PROVIDER_EXPANSIONS) {
    const feature = registry.features.find((candidate) => candidate.feature === expansion.feature);
    if (feature === undefined) {
      violations.push(`preflight registry omits semantic feature ${String(expansion.feature)}`);
      continue;
    }
    if (feature.check !== `${String(expansion.feature)}.providers`) {
      violations.push(`preflight feature ${String(expansion.feature)} check contradicts semantic feature check`);
    }
    if (feature.minimumHealthyProviders !== expansion.minimumHealthyProviders) {
      violations.push(`preflight feature ${String(expansion.feature)} minimum healthy providers contradicts semantic expectation`);
    }
    const providerChecks = registry.providers
      .filter((provider) => provider.capabilities.includes(feature.providerCapability))
      .map((provider) => PreflightCheckIdSchema.parse(`provider.${provider.provider}`));
    if (!sameOrderedValues(providerChecks, expansion.providerChecks)) {
      violations.push(`preflight feature ${String(expansion.feature)} provider authority contradicts semantic expansion`);
    }
  }
  for (const feature of registry.features) {
    if (!PREFLIGHT_FEATURE_PROVIDER_EXPANSIONS.some((expectation) => expectation.feature === feature.feature)) {
      violations.push(`preflight registry names unmodeled semantic feature ${String(feature.feature)}`);
    }
  }
}

export function auditPreflightSemanticRegistry(registry: PreflightSemanticRegistryView): readonly string[] {
  const violations: string[] = [];
  const checks = new Map(registry.checks.map((check) => [check.id, check]));
  const expectations = new Map(PREFLIGHT_CHECK_EXPECTATIONS.map((expectation) => [expectation.id, expectation]));
  for (const expectation of PREFLIGHT_CHECK_EXPECTATIONS) {
    const check = checks.get(expectation.id);
    if (check === undefined) {
      violations.push(`preflight registry omits semantic check ${expectation.id}`);
      continue;
    }
    const expectedSeverity = expectation.mandatoryFor.length === 0 ? "warning" : "error";
    if (check.severity !== expectedSeverity) {
      violations.push(`preflight check ${expectation.id} severity ${check.severity} contradicts ${expectedSeverity}`);
    }
    if (!sameOrderedValues(check.capabilities, expectation.selectedFor)) {
      violations.push(`preflight check ${expectation.id} capabilities contradict semantic selection`);
    }
    const blocking = [...new Set(registry.dependencies
      .filter((dependency) => dependency.check === expectation.id && dependency.requirement === "blocking")
      .flatMap((dependency) => dependency.capabilities))];
    if (!sameOrderedValues(blocking, expectation.mandatoryFor)) {
      violations.push(`preflight check ${expectation.id} blocking authority contradicts semantic mandatory capabilities`);
    }
  }
  for (const check of registry.checks) {
    if (!expectations.has(check.id)) {
      violations.push(`preflight registry names unmodeled semantic check ${check.id}`);
    }
  }
  auditFeatures(registry, violations);
  return violations;
}
