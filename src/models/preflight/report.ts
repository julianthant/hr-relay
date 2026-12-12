import { z } from "zod";
import {
  FEATURE_RUNTIME_SPECS,
  PREFLIGHT_CHECKS,
  PROVIDER_ADAPTER_SPECS,
  RUNTIME_DEPENDENCIES,
} from "../runtime/runtime-dependencies.js";
import {
  PreflightReportWireSchema,
  RuntimeCapabilitySchema,
  createPreflightRerunCommandResultSchema,
  type PreflightCheckId,
  type RuntimeCapability,
} from "./preflight-contract.js";
import {
  auditPreflightSemanticRegistry,
  expectedPreflightChecks,
  mandatoryCapabilitiesForPreflightCheck,
  providerChecksForFeature,
  providerSupportsFeature,
} from "../../rules/preflight/preflight-semantics.js";

import { PreflightObservationSchema } from "./runner-execution.js";
import type { BuildPreflightReportInput } from "./preflight.js";

function duplicateValues(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  return [...new Set(values.filter((value) => {
    if (seen.has(value)) return true;
    seen.add(value);
    return false;
  }))];
}

function selectedChecks(capabilities: readonly RuntimeCapability[]) {
  const registered = new Map(PREFLIGHT_CHECKS.map((check) => [check.id, check]));
  return expectedPreflightChecks(capabilities).map((expectation) => {
    const check = registered.get(expectation.id);
    if (check === undefined) throw new Error(`preflight registry omits semantic check ${expectation.id}`);
    return check;
  });
}

function blockingCapabilitiesForCheck(
  check: (typeof PREFLIGHT_CHECKS)[number],
  requestedCapabilities: readonly RuntimeCapability[],
): readonly RuntimeCapability[] {
  return mandatoryCapabilitiesForPreflightCheck(check.id, requestedCapabilities);
}

export const PreflightReportSchema = PreflightReportWireSchema;

export const PreflightRerunCommandResultSchema = createPreflightRerunCommandResultSchema(PreflightReportSchema);

export function assertPreflightSemanticRegistry(): void {
  const violations = auditPreflightSemanticRegistry({
    checks: PREFLIGHT_CHECKS,
    dependencies: RUNTIME_DEPENDENCIES,
    features: FEATURE_RUNTIME_SPECS,
    providers: PROVIDER_ADAPTER_SPECS,
  });
  if (violations.length > 0) {
    throw new Error(`preflight runtime registry contradicts browser-safe semantic authority: ${violations.join("; ")}`);
  }
}

export function parseRequestedCapabilities(capabilitiesInput: readonly RuntimeCapability[]): readonly RuntimeCapability[] {
  const capabilities = z.array(RuntimeCapabilitySchema).min(1).parse(capabilitiesInput);
  const duplicates = duplicateValues(capabilities);
  if (duplicates.length > 0) throw new Error(`requested capabilities contain duplicates: ${duplicates.join(", ")}`);
  return capabilities;
}

export function requiredPreflightChecks(capabilitiesInput: readonly RuntimeCapability[]): readonly PreflightCheckId[] {
  const capabilities = parseRequestedCapabilities(capabilitiesInput);
  return selectedChecks(capabilities).map(({ id }) => id);
}

function reportChecks(input: BuildPreflightReportInput) {
  const requestedCapabilities = parseRequestedCapabilities(input.requestedCapabilities);
  const observations = z.array(PreflightObservationSchema).parse(input.observations);
  const checkIds = observations.map(({ check }) => check);
  const duplicateChecks = duplicateValues(checkIds);
  if (duplicateChecks.length > 0) {
    throw new Error(`preflight observations contain duplicate check ids: ${duplicateChecks.join(", ")}`);
  }

  const registeredIds = new Set(PREFLIGHT_CHECKS.map(({ id }) => id));
  const unknown = checkIds.filter((id) => !registeredIds.has(id));
  if (unknown.length > 0) throw new Error(`preflight observations contain unknown checks: ${unknown.join(", ")}`);

  const selected = selectedChecks(requestedCapabilities);
  const selectedIds = new Set(selected.map(({ id }) => id));
  const unrequested = checkIds.filter((id) => !selectedIds.has(id));
  if (unrequested.length > 0) throw new Error(`preflight observations contain unrequested checks: ${unrequested.join(", ")}`);
  const missing = selected.filter(({ id }) => !checkIds.includes(id)).map(({ id }) => id);
  if (missing.length > 0) throw new Error(`preflight observations omit selected checks: ${missing.join(", ")}`);

  const byCheck = new Map(observations.map((observation) => [observation.check, observation]));
  for (const feature of FEATURE_RUNTIME_SPECS) {
    if (!requestedCapabilities.includes(feature.feature)) continue;
    const providerObservations = providerChecksForFeature(feature.feature).map((check) => byCheck.get(check));
    const healthyProviders = providerObservations.filter((observation) => observation?.state === "healthy" && providerSupportsFeature(observation.availableFor, feature.feature)).length;
    const shouldBeHealthy = healthyProviders >= feature.minimumHealthyProviders;
    const featureObservation = byCheck.get(feature.check);
    if (featureObservation === undefined || (featureObservation.state === "healthy") !== shouldBeHealthy) {
      throw new Error(
        `${String(feature.feature)} provider-set observation contradicts ${String(healthyProviders)} healthy provider observation(s)`,
      );
    }
  }
  return { requestedCapabilities, selected, byCheck };
}

export function buildPreflightReport(input: BuildPreflightReportInput): z.infer<typeof PreflightReportSchema> {
  const { requestedCapabilities, selected, byCheck } = reportChecks(input);
  const results = selected.map((check) => {
    const observation = byCheck.get(check.id);
    if (observation === undefined) throw new Error(`selected preflight check ${check.id} has no observation`);
    if (observation.state === "healthy") return { status: "pass" as const, check: check.id, summary: observation.summary, ...(observation.availableFor === undefined ? {} : { availableFor: observation.availableFor }) };
    const blocks = blockingCapabilitiesForCheck(check, requestedCapabilities);
    if (check.severity === "warning") return {
      status: "warning" as const,
      check: check.id,
      summary: observation.summary,
      impact: observation.impact,
      remediation: check.remediation,
    };
    if (blocks.length === 0) throw new Error(`error-severity preflight check ${check.id} resolves no requested blocking capability`);
    return {
      status: "fail" as const,
      check: check.id,
      summary: observation.summary,
      blocks,
      remediation: check.remediation,
    };
  });
  return PreflightReportSchema.parse({
    configFingerprint: input.configFingerprint,
    descriptorFingerprint: input.descriptorFingerprint,
    checkedAt: input.clock.now().toISOString(),
    requestedCapabilities,
    results,
  });
}
