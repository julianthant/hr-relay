import { z } from "zod";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { RUNTIME_ENVIRONMENT_REGISTRY, RuntimeEnvironmentRegistrySchema } from "./runtime-environment.js";
import { ScenarioIdSchema } from "../../rules/identity/ids.js";
import { SecretNameSchema } from "../config/secrets.js";
import { PREFLIGHT_SCENARIO_MANIFESTS, PreflightScenarioIdSchema } from "../trust/preflight-scenarios.js";
import { PreflightCheckIdSchema, RuntimeCapabilitySchema } from "../preflight/preflight-contract.js";
import { BROWSER_SESSION_CAPABILITIES } from "../../rules/preflight/preflight-semantics.js";

import {
  RuntimeDependencyIdSchema, RuntimeConsumerIdSchema, RuntimeConsumerSpecSchema, RUNTIME_CONSUMERS,
  SystemRuntimeSpecSchema, SYSTEM_RUNTIME_SPECS, ProviderAdapterSpecSchema, PROVIDER_ADAPTER_SPECS,
  LocalProviderAdapterSpecSchema, LOCAL_PROVIDER_ADAPTER_SPECS, FeatureRuntimeSpecSchema, FEATURE_RUNTIME_SPECS,
} from "./runtime-specs.js";

export const RuntimeDependencySpecSchema = z.strictObject({
  id: RuntimeDependencyIdSchema,
  kind: z.enum(["runtime", "browser", "config", "path", "storage", "port", "endpoint", "secret", "provider", "feature"]),
  requirement: z.enum(["blocking", "optional"]),
  capabilities: z.array(RuntimeCapabilitySchema).min(1),
  check: PreflightCheckIdSchema,
  consumer: RuntimeConsumerIdSchema,
  scenario: PreflightScenarioIdSchema,
  justification: z.string().min(1),
  secretNames: z.array(SecretNameSchema).optional(),
});

function endpointDependencies() {
  return SYSTEM_RUNTIME_SPECS.map(({ system, consumer }) => ({
    id: `endpoint.${system}.prod`,
    kind: "endpoint",
    requirement: "blocking",
    capabilities: [`system.${system}.prod`],
    check: `endpoint.${system}.prod`,
    consumer,
    scenario: "preflight/endpoint-prod",
    justification: `the ${system} production driver requires its complete registered route set`,
  }));
}

function providerDependencies() {
  return PROVIDER_ADAPTER_SPECS.map(({ provider, consumer }) => ({
    id: `provider.${provider}`,
    kind: "provider",
    requirement: "optional",
    capabilities: [`provider.${provider}`],
    check: `provider.${provider}`,
    consumer,
    scenario: "preflight/provider-unavailable",
    justification: `${provider} is an optional provider cell and becomes relevant only through an explicitly selected provider-backed feature`,
  }));
}

function featureDependencies() {
  return FEATURE_RUNTIME_SPECS.map((feature) => ({
    id: feature.dependency,
    kind: "feature",
    requirement: "blocking",
    capabilities: [feature.feature],
    check: feature.check,
    consumer: feature.consumer,
    scenario: feature.scenario,
    justification: feature.justification,
  }));
}

export const RUNTIME_DEPENDENCIES = deepFreeze(RuntimeDependencySpecSchema.array().parse([
  { id: "runtime.node", kind: "runtime", requirement: "blocking", capabilities: ["dashboard.serve", "executor.run"], check: "runtime.compatibility", consumer: "runtime-composition", scenario: "preflight/runtime-mismatch", justification: "both runtime surfaces require the pinned Node engine" },
  { id: "runtime.package-lock", kind: "runtime", requirement: "blocking", capabilities: ["dashboard.serve", "executor.run"], check: "runtime.compatibility", consumer: "runtime-composition", scenario: "preflight/runtime-mismatch", justification: "both runtime surfaces require dependencies matching the reviewed package lock" },
  { id: "browser.chromium", kind: "browser", requirement: "blocking", capabilities: ["executor.run"], check: "browser.assets", consumer: "system-driver", scenario: "preflight/browser-missing", justification: "executor tasks cannot launch their isolated browser without Chromium" },
  { id: "browser.duo-extension", kind: "browser", requirement: "blocking", capabilities: ["executor.run"], check: "browser.assets", consumer: "system-driver", scenario: "preflight/browser-missing", justification: "Fast Duo requires the registered browser extension" },
  { id: "browser.duo-key", kind: "browser", requirement: "blocking", capabilities: BROWSER_SESSION_CAPABILITIES, check: "browser.duo-key", consumer: "system-driver", scenario: "preflight/browser-missing", justification: "Fast Duo browser sessions require a ready security key for the current profile" },
  { id: "config.resolved", kind: "config", requirement: "blocking", capabilities: ["dashboard.serve", "executor.run"], check: "config.valid", consumer: "runtime-composition", scenario: "preflight/config-invalid", justification: "dashboard and executor decisions require one strict resolved config snapshot" },
  { id: "path.state", kind: "path", requirement: "blocking", capabilities: ["dashboard.serve", "executor.run"], check: "filesystem.health", consumer: "authority-storage", scenario: "preflight/low-disk", justification: "runtime authority requires a writable isolated state root" },
  { id: "path.artifact", kind: "path", requirement: "blocking", capabilities: ["dashboard.serve", "executor.run"], check: "filesystem.health", consumer: "artifact-storage", scenario: "preflight/low-disk", justification: "runtime evidence requires a writable isolated artifact root" },
  { id: "storage.disk-space", kind: "storage", requirement: "blocking", capabilities: ["dashboard.serve", "executor.run"], check: "filesystem.health", consumer: "authority-storage", scenario: "preflight/low-disk", justification: "authority and evidence writes must not start without sufficient disk capacity" },
  { id: "storage.sqlite", kind: "storage", requirement: "blocking", capabilities: ["dashboard.serve", "executor.run"], check: "authority.health", consumer: "authority-storage", scenario: "preflight/corrupt-db", justification: "dashboard projections and executor transitions both depend on valid authority state" },
  { id: "storage.backup", kind: "storage", requirement: "blocking", capabilities: ["executor.run"], check: "authority.health", consumer: "recovery-service", scenario: "preflight/corrupt-db", justification: "write-capable execution requires a verified recovery path" },
  { id: "port.backend", kind: "port", requirement: "blocking", capabilities: ["dashboard.serve"], check: "ports.available", consumer: "dashboard-startup", scenario: "preflight/port-busy", justification: "the isolated dashboard backend cannot serve on an occupied reserved port" },
  { id: "port.frontend", kind: "port", requirement: "blocking", capabilities: ["dashboard.serve"], check: "ports.available", consumer: "dashboard-startup", scenario: "preflight/port-busy", justification: "the isolated dashboard frontend cannot serve on an occupied reserved port" },
  { id: "fiscal.current", kind: "config", requirement: "blocking", capabilities: ["workflow.kuali-fill"], check: "fiscal.current", consumer: "workflow-enqueue", scenario: "preflight/fiscal-stale", justification: "Kuali date fills require the current fiscal-year values and must never reuse stale dates" },
  { id: "secret.ucpath-sso", kind: "secret", requirement: "blocking", capabilities: ["system.ucpath.prod", "system.crm.prod", "system.onbase.prod", "system.kuali.prod", "system.servicenow.prod", "system.i9.prod", "system.new-kronos.prod", "system.old-kronos.prod"], check: "secrets.ucpath-sso", consumer: "workflow-enqueue", scenario: "preflight/workflow-secret-missing", justification: "selected SSO-backed system instances require both UCPath SSO credential fields", secretNames: ["ucpathUserId", "ucpathPassword"] },
  { id: "profile.timekeeper", kind: "runtime", requirement: "blocking", capabilities: ["workflow.kuali-fill"], check: "profile.identity", consumer: "workflow-enqueue", scenario: "preflight/workflow-secret-missing", justification: "Kuali fill descriptors require an operator timekeeper identity" },
  { id: "secret.sharepoint-roster", kind: "secret", requirement: "blocking", capabilities: ["workflow.sharepoint-download", "system.sharepoint.prod"], check: "secrets.sharepoint-roster", consumer: "workflow-enqueue", scenario: "preflight/workflow-secret-missing", justification: "the selected roster download requires its registered SharePoint source URL", secretNames: ["sharepointOnboardingRosterUrl"] },
  ...featureDependencies(),
  ...endpointDependencies(),
  ...providerDependencies(),
]));

export const PreflightCheckSpecSchema = z.strictObject({
  id: PreflightCheckIdSchema,
  scope: z.enum(["dashboard", "executor", "workflow", "system", "feature"]),
  severity: z.enum(["warning", "error"]),
  runner: z.enum(["pure", "io"]),
  dependencies: z.array(RuntimeDependencyIdSchema).min(1),
  capabilities: z.array(RuntimeCapabilitySchema).min(1),
  consumer: RuntimeConsumerIdSchema,
  scenarios: z.array(PreflightScenarioIdSchema).min(1),
  timeoutMs: z.number().int().positive(),
  redaction: z.enum(["safe-summary", "path-basename", "presence-only"]),
  remediation: z.string().min(1),
});

function endpointChecks() {
  return SYSTEM_RUNTIME_SPECS.map(({ system, consumer }) => ({
    id: `endpoint.${system}.prod`,
    scope: "system",
    severity: "error",
    runner: "pure",
    dependencies: [`endpoint.${system}.prod`],
    capabilities: [`system.${system}.prod`],
    consumer,
    scenarios: ["preflight/endpoint-prod"],
    timeoutMs: 1_000,
    redaction: "safe-summary",
    remediation: "repair the registered endpoint",
  }));
}

function providerChecks() {
  return PROVIDER_ADAPTER_SPECS.map(({ provider, consumer }) => ({
    id: `provider.${provider}`,
    scope: "feature",
    severity: "warning",
    runner: "pure",
    dependencies: [`provider.${provider}`],
    capabilities: [`provider.${provider}`],
    consumer,
    scenarios: ["preflight/provider-unavailable"],
    timeoutMs: 1_000,
    redaction: "presence-only",
    remediation: "configure a registered provider cell or leave the optional capability unavailable",
  }));
}

function providersForFeature(feature: z.infer<typeof FeatureRuntimeSpecSchema>) {
  return PROVIDER_ADAPTER_SPECS
    .filter(({ capabilities }) => capabilities.includes(feature.providerCapability))
    .map(({ provider }) => `provider.${provider}`);
}

function featureChecks() {
  return FEATURE_RUNTIME_SPECS.map((feature) => ({
    id: feature.check,
    scope: "feature",
    severity: "error",
    runner: "pure",
    dependencies: [feature.dependency, ...providersForFeature(feature)],
    capabilities: [feature.feature],
    consumer: feature.consumer,
    scenarios: [feature.scenario],
    timeoutMs: 1_000,
    redaction: "presence-only",
    remediation: `configure at least ${String(feature.minimumHealthyProviders)} registered provider cell for ${feature.providerCapability}`,
  }));
}

export const PREFLIGHT_CHECKS = deepFreeze(PreflightCheckSpecSchema.array().parse([
  { id: "runtime.compatibility", scope: "dashboard", severity: "error", runner: "io", dependencies: ["runtime.node", "runtime.package-lock"], capabilities: ["dashboard.serve", "executor.run"], consumer: "runtime-composition", scenarios: ["preflight/runtime-mismatch"], timeoutMs: 1_000, redaction: "safe-summary", remediation: "install the pinned Node and package-lock dependencies" },
  { id: "browser.assets", scope: "executor", severity: "error", runner: "io", dependencies: ["browser.chromium", "browser.duo-extension"], capabilities: ["executor.run"], consumer: "system-driver", scenarios: ["preflight/browser-missing"], timeoutMs: 5_000, redaction: "path-basename", remediation: "install Chromium and the registered Duo extension asset" },
  { id: "browser.duo-key", scope: "system", severity: "error", runner: "io", dependencies: ["browser.duo-key"], capabilities: BROWSER_SESSION_CAPABILITIES, consumer: "system-driver", scenarios: ["preflight/browser-missing"], timeoutMs: 5_000, redaction: "presence-only", remediation: "set up a Duo security key in Settings" },
  { id: "config.valid", scope: "dashboard", severity: "error", runner: "pure", dependencies: ["config.resolved"], capabilities: ["dashboard.serve", "executor.run"], consumer: "runtime-composition", scenarios: ["preflight/config-invalid"], timeoutMs: 1_000, redaction: "safe-summary", remediation: "repair the strict settings/config input" },
  { id: "filesystem.health", scope: "dashboard", severity: "error", runner: "io", dependencies: ["path.state", "path.artifact", "storage.disk-space"], capabilities: ["dashboard.serve", "executor.run"], consumer: "authority-storage", scenarios: ["preflight/low-disk"], timeoutMs: 5_000, redaction: "path-basename", remediation: "repair rebuild directory permissions or free disk space" },
  { id: "authority.health", scope: "dashboard", severity: "error", runner: "io", dependencies: ["storage.sqlite", "storage.backup"], capabilities: ["dashboard.serve", "executor.run"], consumer: "authority-storage", scenarios: ["preflight/corrupt-db"], timeoutMs: 10_000, redaction: "path-basename", remediation: "stop Relay and run `npm run cli -- storage doctor` to name the problem; repair a missing run root with `npm run cli -- storage repair-span-root --run <run-id>`" },
  { id: "ports.available", scope: "dashboard", severity: "error", runner: "io", dependencies: ["port.backend", "port.frontend"], capabilities: ["dashboard.serve"], consumer: "dashboard-startup", scenarios: ["preflight/port-busy"], timeoutMs: 1_000, redaction: "safe-summary", remediation: "free the reserved rebuild ports" },
  { id: "fiscal.current", scope: "workflow", severity: "error", runner: "pure", dependencies: ["fiscal.current"], capabilities: ["workflow.kuali-fill"], consumer: "workflow-enqueue", scenarios: ["preflight/fiscal-stale"], timeoutMs: 1_000, redaction: "safe-summary", remediation: "configure a non-stale current-fiscal-year entry" },
  { id: "secrets.ucpath-sso", scope: "system", severity: "error", runner: "pure", dependencies: ["secret.ucpath-sso"], capabilities: ["system.ucpath.prod", "system.crm.prod", "system.onbase.prod", "system.kuali.prod", "system.servicenow.prod", "system.i9.prod", "system.new-kronos.prod", "system.old-kronos.prod"], consumer: "workflow-enqueue", scenarios: ["preflight/workflow-secret-missing"], timeoutMs: 1_000, redaction: "presence-only", remediation: "configure ucpathUserId and ucpathPassword in protected Settings" },
  { id: "profile.identity", scope: "workflow", severity: "error", runner: "pure", dependencies: ["profile.timekeeper"], capabilities: ["workflow.kuali-fill"], consumer: "workflow-enqueue", scenarios: ["preflight/workflow-secret-missing"], timeoutMs: 1_000, redaction: "presence-only", remediation: "sign in to the profile whose name should be used for timekeeping" },
  { id: "secrets.sharepoint-roster", scope: "workflow", severity: "error", runner: "pure", dependencies: ["secret.sharepoint-roster"], capabilities: ["workflow.sharepoint-download", "system.sharepoint.prod"], consumer: "workflow-enqueue", scenarios: ["preflight/workflow-secret-missing"], timeoutMs: 1_000, redaction: "presence-only", remediation: "configure sharepointOnboardingRosterUrl in protected Settings" },
  ...featureChecks(),
  ...endpointChecks(),
  ...providerChecks(),
]));

export const RuntimeDependencyRegistrySchema = z.strictObject({
  environment: RuntimeEnvironmentRegistrySchema,
  consumers: z.array(RuntimeConsumerSpecSchema).min(1),
  scenarios: z.array(ScenarioIdSchema).min(1),
  systems: z.array(SystemRuntimeSpecSchema).min(1),
  providers: z.array(ProviderAdapterSpecSchema).min(1),
  localProviders: z.array(LocalProviderAdapterSpecSchema).min(1),
  features: z.array(FeatureRuntimeSpecSchema),
  dependencies: z.array(RuntimeDependencySpecSchema).min(1),
  checks: z.array(PreflightCheckSpecSchema).min(1),
});

export const RUNTIME_DEPENDENCY_REGISTRY = deepFreeze(RuntimeDependencyRegistrySchema.parse({
  environment: RUNTIME_ENVIRONMENT_REGISTRY,
  consumers: RUNTIME_CONSUMERS,
  scenarios: PREFLIGHT_SCENARIO_MANIFESTS.map(({ id }) => id),
  systems: SYSTEM_RUNTIME_SPECS,
  providers: PROVIDER_ADAPTER_SPECS,
  localProviders: LOCAL_PROVIDER_ADAPTER_SPECS,
  features: FEATURE_RUNTIME_SPECS,
  dependencies: RUNTIME_DEPENDENCIES,
  checks: PREFLIGHT_CHECKS,
}));
