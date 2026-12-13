import { z } from "zod";
import { ScenarioIdSchema } from "../../../../rules/identity/ids.js";
import { UiPortMapRowReferenceSchema } from "../../../../models/ui/contracts.js";
import { PREFLIGHT_SCENARIO_MANIFESTS } from "../../../../models/trust/preflight-scenarios.js";

import { CrmUiRegistrySchema, CrmUiEvidenceBindingInputSchema } from "./registry-schema.js";
import { CRM_UI_REGISTRY } from "./registry-data.js";
export { CRM_UI_REGISTRY } from "./registry-data.js";

function auditElements(registry: z.infer<typeof CrmUiRegistrySchema>, issues: string[]) {
  const elements = new Map(registry.elements.map((element) => [element.id, element]));
  const states = new Map(registry.states.map((state) => [state.id, state]));
  for (const element of registry.elements) {
    for (const state of element.requiredStates) {
      const stateDefinition = states.get(state);
      if (stateDefinition === undefined) issues.push(`${element.id} references unknown state ${state}`);
      else if (stateDefinition.screen !== element.screen) issues.push(`${element.id} required state crosses screens`);
    }
    if (element.locator.kind === "row-cells" || element.locator.kind === "row-name-link") {
      if (!elements.has(element.locator.rowElement)) {
        issues.push(`${element.id} references unknown row element ${element.locator.rowElement}`);
      }
    }
  }
  for (const state of registry.states) {
    for (const evidence of state.evidence) {
      if (evidence.kind === "element" && !elements.has(evidence.element)) {
        issues.push(`${state.id} references unknown evidence element ${evidence.element}`);
      }
    }
  }
  for (const observation of registry.observations) {
    if (!elements.has(observation.read.element)) {
      issues.push(`${observation.id} reads an unknown CRM element`);
    }
  }
}

function auditScenarios(registry: z.infer<typeof CrmUiRegistrySchema>, issues: string[]) {
  const facts = [...registry.screens, ...registry.elements, ...registry.states, ...registry.observations];
  const globalScenarioIds = [
    ...PREFLIGHT_SCENARIO_MANIFESTS.map(({ id }) => ScenarioIdSchema.parse(id)),
    ...registry.scenarios.map(({ id }) => id),
  ];
  if (new Set(globalScenarioIds).size !== globalScenarioIds.length) {
    issues.push("CRM UI scenario ids must be globally unique");
  }
  const semanticIds = new Set(facts.map(fact => fact.id));
  const referencedScenarios = new Set(facts.flatMap(({ verification: value }) => value.scenarios));
  for (const scenario of registry.scenarios) {
    for (const id of scenario.semanticIds) {
      if (!semanticIds.has(id)) issues.push(`${scenario.id} references unknown CRM semantic id ${id}`);
    }
    if (!referencedScenarios.has(scenario.id)) issues.push(`CRM verification scenario ${scenario.id} is vacuous`);
  }
}

export function auditCrmUiRegistry(registryInput: unknown = CRM_UI_REGISTRY): readonly string[] {
  const result = CrmUiRegistrySchema.safeParse(registryInput);
  if (!result.success) return result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  const registry = result.data;
  const issues: string[] = [];
  const allIds = [
    ...registry.screens.map(({ id }) => id),
    ...registry.elements.map(({ id }) => id),
    ...registry.states.map(({ id }) => id),
    ...registry.observations.map(({ id }) => id),
  ];
  if (new Set(allIds).size !== allIds.length) issues.push("CRM semantic UI ids must be globally unique");
  const searchTerms = [...registry.screens, ...registry.elements, ...registry.states, ...registry.observations]
    .flatMap((fact) => fact.searchTerms.map((term) => term.trim().toLowerCase()));
  if (new Set(searchTerms).size !== searchTerms.length) issues.push("CRM search terms must resolve to one canonical id");
  const screens = new Set(registry.screens.map(({ id }) => id));
  const scenarios = new Set(registry.scenarios.map(({ id }) => id));
  const facts = [...registry.screens, ...registry.elements, ...registry.states, ...registry.observations];
  for (const fact of facts) {
    if (fact.system !== "crm") issues.push(`${fact.id} crosses the CRM system boundary`);
    for (const scenario of fact.verification.scenarios) {
      if (!scenarios.has(scenario)) issues.push(`${fact.id} references unknown verification scenario ${scenario}`);
    }
  }
  for (const fact of [...registry.elements, ...registry.states, ...registry.observations]) {
    if (!screens.has(fact.screen)) issues.push(`${fact.id} references an unknown CRM screen`);
  }
  auditElements(registry, issues);
  auditScenarios(registry, issues);
  return issues;
}

function portRowKey(row: z.infer<typeof UiPortMapRowReferenceSchema>): string {
  return `${row.system}:${row.legacyKey}`;
}

function registryFacts() {
  return [
    ...CRM_UI_REGISTRY.screens.map((fact) => ({ ...fact, screen: fact.id })),
    ...CRM_UI_REGISTRY.elements,
    ...CRM_UI_REGISTRY.states,
    ...CRM_UI_REGISTRY.observations,
  ];
}

function auditEvidence(fact: ReturnType<typeof registryFacts>[number],
  evidenceByRef: z.infer<typeof CrmUiEvidenceBindingInputSchema>["evidenceByRef"], issues: string[]) {
  const expectedRows = fact.verification.portMapRows.map(portRowKey);
  const evidenceRefs = [
    [fact.verification.fixtureEvidenceRef, "deterministic-fixture"],
    [fact.verification.liveReadOnlyEvidenceRef, "live-read-only"],
  ] as const;
  for (const [ref, evidenceKind] of evidenceRefs) {
    const manifest = evidenceByRef[ref];
    if (manifest === undefined) {
      issues.push(`${fact.id} is missing CRM evidence manifest ${ref}`);
      continue;
    }
    if (manifest.evidenceKind !== evidenceKind) issues.push(`${fact.id} ${ref} has the wrong evidence kind`);
    if (manifest.system !== "crm") issues.push(`${fact.id} ${ref} crosses systems`);
    if (manifest.verifiedAt !== fact.verification.verifiedAt) issues.push(`${fact.id} ${ref} verification date drifted`);
    if (!manifest.screens.includes(fact.screen)) issues.push(`${fact.id} ${ref} omits screen ${fact.screen}`);
    const assertions = manifest.assertions.filter(({ semanticId }) => semanticId === fact.id);
    if (assertions.length !== 1) issues.push(`${fact.id} ${ref} must have exactly one evidence assertion`);
    for (const assertion of assertions) {
      if (assertion.screen !== fact.screen) issues.push(`${fact.id} ${ref} assertion screen drifted`);
      if (!fact.verification.scenarios.includes(assertion.scenarioId)) {
        issues.push(`${fact.id} ${ref} assertion scenario drifted`);
      }
      if (JSON.stringify(assertion.portMapRows.map(portRowKey)) !== JSON.stringify(expectedRows)) {
        issues.push(`${fact.id} ${ref} assertion port-map rows drifted`);
      }
    }
  }
}

export function auditCrmUiEvidenceBindings(input: unknown): readonly string[] {
  const parsed = CrmUiEvidenceBindingInputSchema.safeParse(input);
  if (!parsed.success) return parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  const { evidenceByRef, portBindings } = parsed.data;
  const issues: string[] = [];
  const facts = registryFacts();
  const factsById = new Map(facts.map((fact) => [fact.id, fact]));
  const bindingsByRow = new Map(portBindings.map((binding) => [
    portRowKey({ system: binding.system, legacyKey: binding.legacyKey }),
    binding,
  ]));
  for (const fact of facts) {
    for (const row of fact.verification.portMapRows) {
      if (!bindingsByRow.has(portRowKey(row))) {
        issues.push(`${fact.id} references unknown CRM port-map row ${portRowKey(row)}`);
      }
    }
    auditEvidence(fact, evidenceByRef, issues);
  }
  for (const [ref, manifest] of Object.entries(evidenceByRef)) {
    for (const assertion of manifest.assertions) {
      if (!factsById.has(assertion.semanticId)) issues.push(`${ref} asserts unknown CRM semantic id ${assertion.semanticId}`);
    }
  }
  for (const element of CRM_UI_REGISTRY.elements) {
    const binding = bindingsByRow.get(portRowKey({ system: "crm", legacyKey: element.selectorKey }));
    if (binding === undefined || binding.canonicalId !== element.id) {
      issues.push(`${element.id} does not resolve to its exact CRM ported row`);
      continue;
    }
    if (binding.evidence.verifiedAt !== element.verification.verifiedAt
      || binding.evidence.fixtureEvidenceRef !== element.verification.fixtureEvidenceRef
      || binding.evidence.liveReadOnlyEvidenceRef !== element.verification.liveReadOnlyEvidenceRef) {
      issues.push(`${element.id} CRM port-map evidence drifted`);
    }
  }
  return issues;
}
