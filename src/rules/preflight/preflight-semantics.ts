import type { z } from "zod";
import {
  PREFLIGHT_CHECK_EXPECTATIONS, PREFLIGHT_FEATURE_PROVIDER_EXPANSIONS, PreflightCheckIdSchema,
  expectedPreflightChecks, mandatoryCapabilitiesForPreflightCheck, preflightExpectation,
  providerChecksForFeature, providerSupportsFeature, type PreflightCheckId, type RuntimeCapability,
} from "./preflight-expectations.js";

export { auditPreflightSemanticRegistry } from "./preflight-registry-audit.js";
export {
  BROWSER_SESSION_CAPABILITIES, PreflightCheckIdSchema, PreflightProviderFeaturesSchema, RuntimeCapabilitySchema,
  expectedPreflightChecks, mandatoryCapabilitiesForPreflightCheck, providerChecksForFeature, providerSupportsFeature,
  type RuntimeCapability, type PreflightCheckId,
} from "./preflight-expectations.js";

function duplicateValues(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  return [...new Set(values.filter((value) => {
    if (seen.has(value)) return true;
    seen.add(value);
    return false;
  }))];
}

interface PreflightResultSemanticView {
  readonly status: "pass" | "warning" | "fail";
  readonly check: PreflightCheckId;
  readonly blocks?: readonly RuntimeCapability[];
  readonly availableFor?: readonly (never)[];
}

interface PreflightReportSemanticView {
  readonly requestedCapabilities: readonly RuntimeCapability[];
  readonly results: readonly PreflightResultSemanticView[];
}

function issue(context: z.RefinementCtx, path: readonly (string | number)[], message: string): void {
  context.addIssue({ code: "custom", path: [...path], message });
}

function validateBlocks(report: PreflightReportSemanticView, context: z.RefinementCtx, index: number, mandatory: readonly RuntimeCapability[]) {
  const result = report.results[index];
  const blocks = result.blocks;
  if (blocks === undefined) return;
  const duplicateBlocks = duplicateValues(blocks);
  if (duplicateBlocks.length > 0) {
    issue(context, ["results", index, "blocks"], `blocks contain duplicates: ${duplicateBlocks.join(", ")}`);
  }
  for (const capability of blocks) {
    if (!report.requestedCapabilities.includes(capability)) {
      issue(context, ["results", index, "blocks"], `blocked capability ${capability} was not requested`);
    }
    if (!mandatory.includes(capability)) {
      issue(context, ["results", index, "blocks"], `check ${result.check} cannot block ${capability}`);
    }
  }
  for (const capability of mandatory) {
    if (!blocks.includes(capability)) {
      issue(context, ["results", index, "blocks"], `check ${result.check} omitted blocked capability ${capability}`);
    }
  }
  if (mandatory.length === 0) {
    issue(context, ["results", index, "status"], `optional check ${result.check} cannot fail`);
  } else if (blocks.length === mandatory.length && !blocks.every((capability, blockIndex) => capability === mandatory[blockIndex])) {
    issue(context, ["results", index, "blocks"], `check ${result.check} blocks are not in expected authority order`);
  }
}

function validateResults(report: PreflightReportSemanticView, context: z.RefinementCtx) {
  for (const [index, result] of report.results.entries()) {
    const expectation = preflightExpectation(result.check);
    if (expectation === undefined) continue;
    if (result.availableFor !== undefined) {
      if (result.status !== "pass" || new Set(result.availableFor).size !== result.availableFor.length
        || result.availableFor.some(feature => !providerChecksForFeature(feature).includes(result.check))) {
        issue(context, ["results", index, "availableFor"], "provider feature availability contradicts its registered capabilities");
      }
    }
    const mandatory = mandatoryCapabilitiesForPreflightCheck(result.check, report.requestedCapabilities);
    if (result.status === "warning" && mandatory.length > 0) {
      issue(context, ["results", index, "status"], `blocking check ${result.check} cannot be a warning`);
    }
    if (result.status !== "fail") continue;
    validateBlocks(report, context, index, mandatory);
  }
}

export function validatePreflightReportSemantics(report: PreflightReportSemanticView, context: z.RefinementCtx): void {
  const registered = new Set(PREFLIGHT_CHECK_EXPECTATIONS.map(({ id }) => id));
  const expected = expectedPreflightChecks(report.requestedCapabilities);
  const expectedIds = new Set(expected.map(({ id }) => id));
  const resultByCheck = new Map(report.results.map((result) => [result.check, result]));

  for (const [index, result] of report.results.entries()) {
    if (!registered.has(result.check)) {
      issue(context, ["results", index, "check"], `unregistered preflight check ${result.check}`);
      continue;
    }
    if (!expectedIds.has(result.check)) {
      issue(context, ["results", index, "check"], `unrequested preflight check ${result.check}`);
    }
  }
  for (const expectation of expected) {
    if (!resultByCheck.has(expectation.id)) {
      issue(context, ["results"], `preflight report omits selected check ${expectation.id}`);
    }
  }
  if (report.results.length === expected.length) {
    for (const [index, expectation] of expected.entries()) {
      const actual = report.results[index];
      if (actual !== undefined && actual.check !== expectation.id) {
        issue(context, ["results", index, "check"], `preflight report check order expects ${expectation.id}, received ${actual.check}`);
      }
    }
  }

  validateResults(report, context);
  for (const expansion of PREFLIGHT_FEATURE_PROVIDER_EXPANSIONS) {
    if (!report.requestedCapabilities.includes(expansion.feature)) continue;
    const providerResults = expansion.providerChecks
      .map((check) => resultByCheck.get(check))
      .filter((result): result is PreflightResultSemanticView => result !== undefined);
    const healthyProviders = providerResults.filter(result => result.status === "pass" && providerSupportsFeature(result.availableFor, expansion.feature)).length;
    const featureResult = resultByCheck.get(PreflightCheckIdSchema.parse(`${String(expansion.feature)}.providers`));
    if (featureResult !== undefined && (featureResult.status === "pass") !== (healthyProviders >= expansion.minimumHealthyProviders)) {
      issue(
        context,
        ["results"],
        `${String(expansion.feature)} provider-set result contradicts ${String(healthyProviders)} healthy provider result(s)`,
      );
    }
  }
}
