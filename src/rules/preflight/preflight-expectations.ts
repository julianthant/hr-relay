import { z } from "zod";
import { deepFreeze } from "../validation/immutability.js";

export const RuntimeCapabilitySchema = z.enum([
  "dashboard.serve",
  "executor.run",
  "workflow.kuali-fill",
  "workflow.sharepoint-download",
  "system.ucpath.prod",
  "system.crm.prod",
  "system.onbase.prod",
  "system.kuali.prod",
  "system.servicenow.prod",
  "system.i9.prod",
  "system.new-kronos.prod",
  "system.old-kronos.prod",
  "system.sharepoint.prod",
  "provider.census", "provider.nominatim",
]);

export const PreflightCheckIdSchema = z.string()
  .regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/)
  .brand<"PreflightCheckId">();

export type RuntimeCapability = z.infer<typeof RuntimeCapabilitySchema>;
export type PreflightCheckId = z.infer<typeof PreflightCheckIdSchema>;

const PreflightCheckSemanticExpectationSchema = z.strictObject({
  id: PreflightCheckIdSchema,
  selectedFor: RuntimeCapabilitySchema.array().min(1),
  mandatoryFor: RuntimeCapabilitySchema.array(),
});
type PreflightCheckSemanticExpectation = z.infer<typeof PreflightCheckSemanticExpectationSchema>;

const SystemIds = [
  "ucpath",
  "crm",
  "onbase",
  "kuali",
  "servicenow",
  "i9",
  "new-kronos",
  "old-kronos",
  "sharepoint",
] as const;

export const BROWSER_SESSION_CAPABILITIES = deepFreeze(SystemIds.map(system => RuntimeCapabilitySchema.parse(`system.${system}.prod`)));

function expectation(
  id: string,
  selectedFor: readonly RuntimeCapability[],
  mandatoryFor: readonly RuntimeCapability[],
): PreflightCheckSemanticExpectation {
  return PreflightCheckSemanticExpectationSchema.parse({ id, selectedFor, mandatoryFor });
}

function systemExpectations(): readonly PreflightCheckSemanticExpectation[] {
  return SystemIds.map((system) => {
    const capability = RuntimeCapabilitySchema.parse(`system.${system}.prod`);
    return expectation(`endpoint.${system}.prod`, [capability], [capability]);
  });
}

function providerExpectations(): readonly PreflightCheckSemanticExpectation[] {
  return RuntimeCapabilitySchema.options
    .filter((capability) => capability.startsWith("provider."))
    .map((capability) => expectation(capability, [capability], []));
}

export const PREFLIGHT_CHECK_EXPECTATIONS = deepFreeze(PreflightCheckSemanticExpectationSchema.array().parse([
  expectation("runtime.compatibility", ["dashboard.serve", "executor.run"], ["dashboard.serve", "executor.run"]),
  expectation("browser.assets", ["executor.run"], ["executor.run"]),
  expectation("browser.duo-key", BROWSER_SESSION_CAPABILITIES, BROWSER_SESSION_CAPABILITIES),
  expectation("config.valid", ["dashboard.serve", "executor.run"], ["dashboard.serve", "executor.run"]),
  expectation("filesystem.health", ["dashboard.serve", "executor.run"], ["dashboard.serve", "executor.run"]),
  expectation("authority.health", ["dashboard.serve", "executor.run"], ["dashboard.serve", "executor.run"]),
  expectation("ports.available", ["dashboard.serve"], ["dashboard.serve"]),
  expectation("fiscal.current", ["workflow.kuali-fill"], ["workflow.kuali-fill"]),
  expectation("secrets.ucpath-sso", [
    "system.ucpath.prod", "system.crm.prod",
    "system.onbase.prod", "system.kuali.prod",
    "system.servicenow.prod", "system.i9.prod",
    "system.new-kronos.prod", "system.old-kronos.prod",
  ], [
    "system.ucpath.prod", "system.crm.prod",
    "system.onbase.prod", "system.kuali.prod",
    "system.servicenow.prod", "system.i9.prod",
    "system.new-kronos.prod", "system.old-kronos.prod",
  ]),
  expectation("profile.identity", ["workflow.kuali-fill"], ["workflow.kuali-fill"]),
  expectation("secrets.sharepoint-roster", ["workflow.sharepoint-download", "system.sharepoint.prod"], ["workflow.sharepoint-download", "system.sharepoint.prod"]),
  ...systemExpectations(),
  ...providerExpectations(),
]));

export const PreflightProviderFeaturesSchema = z.array(z.never()).min(1).max(2);

const FeatureProviderExpansionSchema = z.strictObject({
  feature: z.never(),
  providerChecks: PreflightCheckIdSchema.array().min(1),
  minimumHealthyProviders: z.number().int().positive(),
});
export const PREFLIGHT_FEATURE_PROVIDER_EXPANSIONS = deepFreeze(FeatureProviderExpansionSchema.array().parse([]));

function expandedCapabilities(capabilities: readonly RuntimeCapability[]): ReadonlySet<RuntimeCapability> {
  const expanded = new Set(capabilities);
  for (const expansion of PREFLIGHT_FEATURE_PROVIDER_EXPANSIONS) {
    if (!expanded.has(expansion.feature)) continue;
    for (const providerCheck of expansion.providerChecks) {
      expanded.add(RuntimeCapabilitySchema.parse(providerCheck));
    }
  }
  return expanded;
}

export function expectedPreflightChecks(capabilities: readonly RuntimeCapability[]): readonly PreflightCheckSemanticExpectation[] {
  const expanded = expandedCapabilities(capabilities);
  return PREFLIGHT_CHECK_EXPECTATIONS.filter((check) => check.selectedFor.some((capability) => expanded.has(capability)));
}

export function preflightExpectation(check: PreflightCheckId): PreflightCheckSemanticExpectation | undefined {
  return PREFLIGHT_CHECK_EXPECTATIONS.find((expectation) => expectation.id === check);
}

export function mandatoryCapabilitiesForPreflightCheck(
  check: PreflightCheckId,
  requestedCapabilities: readonly RuntimeCapability[],
): readonly RuntimeCapability[] {
  const expectation = preflightExpectation(check);
  if (expectation === undefined) throw new Error(`unregistered preflight check ${check}`);
  return expectation.mandatoryFor.filter((capability) => requestedCapabilities.includes(capability));
}

export function providerChecksForFeature(feature: never): readonly PreflightCheckId[] {
  const expansion = PREFLIGHT_FEATURE_PROVIDER_EXPANSIONS.find((candidate) => candidate.feature === feature);
  if (expansion === undefined) throw new Error(`preflight feature ${String(feature)} has no provider expansion`);
  return expansion.providerChecks;
}

export function providerSupportsFeature(
  availableFor: readonly (never)[] | undefined,
  feature: never,
): boolean {
  return availableFor === undefined || availableFor.includes(feature);
}
