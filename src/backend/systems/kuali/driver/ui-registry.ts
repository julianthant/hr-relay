import { z } from "zod";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import {
  BrowserSystemIdSchema,
  DateOnlySchema,
  ElementIdSchema,
  ObservationIdSchema,
  PageStateIdSchema,
  ScenarioIdSchema,
  ScreenIdSchema,
} from "../../../../rules/identity/ids.js";
import {
  UiEffectSchema,
  UiEvidenceReferenceSchema,
  UiPortMapRowReferenceSchema,
  UiRoleSchema,
  UiSensitivitySchema,
  UiVerificationEvidenceManifestSchema,
  UiVerificationScenarioSchema,
  UiVerificationSchema,
} from "../../../../models/ui/contracts.js";
import { KUALI_ACTION_LIST_DOCUMENT_LINK } from "../../../../models/ui/kuali-action-list.js";
import { KUALI_RRSS_SAVE_BUTTON } from "../../../../models/ui/kuali-rrss-document.js";
import { PREFLIGHT_SCENARIO_MANIFESTS } from "../../../../models/trust/preflight-scenarios.js";
import { KUALI_RRSS_IDENTITY_ROWS } from "./rrss-identity-ui-registry.js";
import { KUALI_RRSS_READ_ROWS } from "./rrss-read-ui-registry.js";
import { KUALI_RRSS_FINALIZATION_ROWS } from "./rrss-finalization-ui-registry.js";
import { KUALI_ACTION_LIST_ROWS } from "./action-list-ui-registry.js";
import { UiObservationAuthoritySchema, UiObservationValueTypeSchema } from "../../../../models/ui/driver.js";

const SelectorKeySchema = z.string().regex(/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*\(\)$/u);

const KualiLocatorRecipeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("role-exact-name"),
    role: z.enum(["textbox", "button", "combobox", "checkbox", "radio"]),
    name: z.string().min(1),
    exact: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal("role-anchored-value-name"),
    role: z.literal("link"),
    valueKind: z.literal("document-number"),
  }),
]);
export type KualiLocatorRecipe = z.infer<typeof KualiLocatorRecipeSchema>;

const KualiStateEvidenceRuleSchema = z.discriminatedUnion("kind", [

  z.strictObject({ kind: z.literal("action-view-url"), space: z.string().regex(/^[0-9a-f]{24}$/u) }),

  z.strictObject({ kind: z.literal("action-list-url"), space: z.string().regex(/^[0-9a-f]{24}$/u) }),

  z.strictObject({ kind: z.literal("document-number-heading"), level: z.literal(1) }),
  z.strictObject({ kind: z.literal("document-title-form-name"), formName: z.string().min(1) }),
  z.strictObject({ kind: z.literal("element"), element: ElementIdSchema }),
]);

const KualiObservationRecipeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("input-value"),
    element: ElementIdSchema,
    trim: z.literal(true),
    valueType: UiObservationValueTypeSchema,
  }),

  z.strictObject({
    kind: z.literal("document-number-heading"),
    level: z.literal(1),
    trim: z.literal(true),
    valueType: z.literal("document-number"),
  }),
  z.strictObject({
    kind: z.literal("document-title-form-name"),
    trim: z.literal(true),
    valueType: z.literal("form-type"),
  }),

  z.strictObject({
    kind: z.literal("action-list-matched-link-name"),
    element: ElementIdSchema,
    trim: z.literal(true),
    valueType: z.literal("document-number"),
  }),
]);

const ScreenDefinitionSchema = z.strictObject({
  id: ScreenIdSchema,
  system: BrowserSystemIdSchema,
  label: z.string().min(1),
  searchTerms: z.array(z.string().min(1)).min(1),
  sensitivity: UiSensitivitySchema,
  verification: UiVerificationSchema,
});

const ElementDefinitionSchema = z.strictObject({
  id: ElementIdSchema,
  system: BrowserSystemIdSchema,
  screen: ScreenIdSchema,
  label: z.string().min(1),
  searchTerms: z.array(z.string().min(1)).min(1),
  role: UiRoleSchema,
  effect: UiEffectSchema,
  sensitivity: UiSensitivitySchema,
  locator: KualiLocatorRecipeSchema,
  requiredStates: z.array(PageStateIdSchema),
  verification: UiVerificationSchema,
  selectorKey: SelectorKeySchema,
  supersedes: z.array(ElementIdSchema),
});

const PageStateDefinitionSchema = z.strictObject({
  id: PageStateIdSchema,
  system: BrowserSystemIdSchema,
  screen: ScreenIdSchema,
  label: z.string().min(1),
  searchTerms: z.array(z.string().min(1)).min(1),
  sensitivity: UiSensitivitySchema,
  evidence: z.array(KualiStateEvidenceRuleSchema).min(1),
  timeoutMs: z.number().int().positive(),
  verification: UiVerificationSchema,
});

const ObservationDefinitionSchema = z.strictObject({
  id: ObservationIdSchema,
  system: BrowserSystemIdSchema,
  screen: ScreenIdSchema,
  label: z.string().min(1),
  searchTerms: z.array(z.string().min(1)).min(1),
  sensitivity: UiSensitivitySchema,
  valueType: z.enum([...UiObservationValueTypeSchema.options, "document-number", "form-type"]),
  read: KualiObservationRecipeSchema,
  authoritativeFor: z.array(UiObservationAuthoritySchema).min(1),
  verification: UiVerificationSchema,
});

const KualiUiRegistrySchema = z.strictObject({
  system: z.literal("kuali"),
  screens: z.array(ScreenDefinitionSchema).min(1),
  elements: z.array(ElementDefinitionSchema).min(1),
  states: z.array(PageStateDefinitionSchema).min(1),
  observations: z.array(ObservationDefinitionSchema).min(1),
  scenarios: z.array(UiVerificationScenarioSchema).min(1),
});

const KualiUiRegistryPortBindingSchema = z.strictObject({
  system: z.literal("kuali"),
  legacyKey: z.string().min(1),
  disposition: z.literal("ported"),
  semanticKind: z.literal("element"),
  canonicalId: ElementIdSchema,
  evidence: z.strictObject({
    verifiedAt: DateOnlySchema,
    fixtureEvidenceRef: UiEvidenceReferenceSchema,
    liveReadOnlyEvidenceRef: UiEvidenceReferenceSchema,
  }),
});

const KualiUiEvidenceBindingInputSchema = z.strictObject({
  evidenceByRef: z.record(UiEvidenceReferenceSchema, UiVerificationEvidenceManifestSchema),
  portBindings: z.array(KualiUiRegistryPortBindingSchema),
});

export const KUALI_UI_REGISTRY = deepFreeze(KualiUiRegistrySchema.parse({
  system: "kuali",
  screens: [
    ...KUALI_RRSS_IDENTITY_ROWS.screens,
    ...KUALI_ACTION_LIST_ROWS.screens,
  ],
  elements: [
    ...KUALI_RRSS_IDENTITY_ROWS.elements,
    ...KUALI_RRSS_FINALIZATION_ROWS.controls,
    ...KUALI_ACTION_LIST_ROWS.elements,
    ...KUALI_RRSS_READ_ROWS.elements,
  ],
  states: [
    ...KUALI_ACTION_LIST_ROWS.states,
    ...KUALI_RRSS_IDENTITY_ROWS.states,
    ...KUALI_RRSS_READ_ROWS.states,
    ...KUALI_RRSS_FINALIZATION_ROWS.states,
  ],
  observations: [
    ...KUALI_ACTION_LIST_ROWS.observations,
    ...KUALI_RRSS_IDENTITY_ROWS.observations,
    ...KUALI_RRSS_READ_ROWS.observations,
    ...KUALI_RRSS_FINALIZATION_ROWS.observations,
  ],
  scenarios: [
    ...KUALI_RRSS_IDENTITY_ROWS.scenarios,
    ...KUALI_RRSS_FINALIZATION_ROWS.controlsScenarios,
    ...KUALI_RRSS_READ_ROWS.scenarios,
    ...KUALI_RRSS_FINALIZATION_ROWS.scenarios,
    ...KUALI_ACTION_LIST_ROWS.scenarios,
  ],
}));

export function auditKualiUiRegistry(registryInput: unknown = KUALI_UI_REGISTRY): readonly string[] {
  const result = KualiUiRegistrySchema.safeParse(registryInput);
  if (!result.success) return result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  const registry = result.data;
  const issues: string[] = [];
  const allIds = [
    ...registry.screens.map(({ id }) => id),
    ...registry.elements.map(({ id }) => id),
    ...registry.states.map(({ id }) => id),
    ...registry.observations.map(({ id }) => id),
  ];
  if (new Set(allIds).size !== allIds.length) issues.push("Kuali semantic UI ids must be globally unique");
  const searchTerms = [...registry.screens, ...registry.elements, ...registry.states, ...registry.observations]
    .flatMap((fact) => fact.searchTerms.map((term) => term.trim().toLowerCase()));
  if (new Set(searchTerms).size !== searchTerms.length) issues.push("Kuali search terms must resolve to one canonical id");
  const screens = new Set(registry.screens.map(({ id }) => id));
  const scenarios = new Set(registry.scenarios.map(({ id }) => id));
  const facts = [...registry.screens, ...registry.elements, ...registry.states, ...registry.observations];
  for (const fact of facts) {
    if (fact.system !== "kuali") issues.push(`${fact.id} crosses a system boundary`);
    for (const scenario of fact.verification.scenarios) {
      if (!scenarios.has(scenario)) issues.push(`${fact.id} references unknown verification scenario ${scenario}`);
    }
  }
  for (const fact of [...registry.elements, ...registry.states, ...registry.observations]) {
    if (!screens.has(fact.screen)) issues.push(`${fact.id} references an unknown Kuali screen`);
  }
  auditElements(registry, issues);
  auditObservations(registry, issues);
  const semanticIds = new Set(allIds);
  const referencedScenarios = new Set(facts.flatMap(({ verification: value }) => value.scenarios));
  for (const scenario of registry.scenarios) {
    for (const id of scenario.semanticIds) {
      if (!semanticIds.has(id)) issues.push(`${scenario.id} references unknown Kuali semantic id ${id}`);
    }
    if (!referencedScenarios.has(scenario.id)) issues.push(`Kuali verification scenario ${scenario.id} is vacuous`);
  }
  return issues;
}

type Registry = z.infer<typeof KualiUiRegistrySchema>;

function auditElements(registry: Registry, issues: string[]) {
  const states = new Map(registry.states.map((state) => [state.id, state]));
  for (const element of registry.elements) {
    for (const state of element.requiredStates) {
      const stateDefinition = states.get(state);
      if (stateDefinition === undefined) issues.push(`${element.id} references unknown state ${state}`);
      else if (stateDefinition.screen !== element.screen) issues.push(`${element.id} required state crosses screens`);
    }
    if (element.id === KUALI_RRSS_SAVE_BUTTON && element.effect !== "external-commit") {
      issues.push(`${element.id} must declare the external-commit effect`);
    }
    if (element.id !== KUALI_RRSS_SAVE_BUTTON && element.effect === "external-commit") {
      issues.push(`${element.id} may not claim the external-commit effect`);
    }
    if (element.locator.kind === "role-exact-name"
      && element.locator.role === "button" && !element.locator.exact) {
      issues.push(`${element.id} button recipe must be an exact-name match`);
    }

    if (element.locator.kind === "role-anchored-value-name"
      && element.id !== KUALI_ACTION_LIST_DOCUMENT_LINK) {
      issues.push(`${element.id} may not use the anchored Action-List link recipe`);
    }
  }
}

function auditObservations(registry: Registry, issues: string[]) {
  const elements = new Map(registry.elements.map((element) => [element.id, element]));
  for (const state of registry.states) {
    for (const evidence of state.evidence) {
      if (evidence.kind === "element" && !elements.has(evidence.element)) {
        issues.push(`${state.id} references unknown evidence element ${evidence.element}`);
      }
    }
  }
  for (const observation of registry.observations) {
    if ((observation.read.kind === "input-value"
      || observation.read.kind === "action-list-matched-link-name")
      && !elements.has(observation.read.element)) {
      issues.push(`${observation.id} reads an unknown Kuali element`);
    }
  }
  const subjectObservations = registry.observations.filter(({ authoritativeFor }) =>
    authoritativeFor.includes("subject"));
  const personSubjects = subjectObservations.filter(({ valueType }) => valueType === "eid");
  if (personSubjects.length !== 1) {
    issues.push("Kuali must expose exactly one person subject-authoritative observation for the write binding");
  }
  const documentSubjects = subjectObservations.filter(({ valueType }) => valueType === "document-number");
  const documentSubjectScreens = documentSubjects.map(({ screen }) => screen);
  if (new Set(documentSubjectScreens).size !== documentSubjectScreens.length) {
    issues.push("Kuali must expose at most one document subject-authoritative observation per screen");
  }
  if (subjectObservations.length !== personSubjects.length + documentSubjects.length) {
    issues.push("a Kuali subject-authoritative observation must be a person or a document identity");
  }
  const globalScenarioIds = [
    ...PREFLIGHT_SCENARIO_MANIFESTS.map(({ id }) => ScenarioIdSchema.parse(id)),
    ...registry.scenarios.map(({ id }) => id),
  ];
  if (new Set(globalScenarioIds).size !== globalScenarioIds.length) {
    issues.push("Kuali UI scenario ids must be globally unique");
  }
}

function portRowKey(row: z.infer<typeof UiPortMapRowReferenceSchema>): string {
  return `${row.system}:${row.legacyKey}`;
}

export function auditKualiUiEvidenceBindings(input: unknown): readonly string[] {
  const parsed = KualiUiEvidenceBindingInputSchema.safeParse(input);
  if (!parsed.success) return parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  const { evidenceByRef, portBindings } = parsed.data;
  const issues: string[] = [];
  const facts = [
    ...KUALI_UI_REGISTRY.screens.map((fact) => ({ ...fact, screen: fact.id })),
    ...KUALI_UI_REGISTRY.elements,
    ...KUALI_UI_REGISTRY.states,
    ...KUALI_UI_REGISTRY.observations,
  ];
  const factsById = new Map(facts.map((fact) => [fact.id, fact]));
  const bindingsByRow = new Map(portBindings.map((binding) => [
    portRowKey({ system: binding.system, legacyKey: binding.legacyKey }),
    binding,
  ]));
  for (const fact of facts) {
    auditFact(fact, { evidenceByRef, bindingsByRow }, issues);
  }
  for (const [ref, manifest] of Object.entries(evidenceByRef)) {
    for (const assertion of manifest.assertions) {
      if (!factsById.has(assertion.semanticId)) issues.push(`${ref} asserts unknown Kuali semantic id ${assertion.semanticId}`);
    }
  }
  for (const element of KUALI_UI_REGISTRY.elements) {
    const binding = bindingsByRow.get(portRowKey({ system: "kuali", legacyKey: element.selectorKey }));
    if (binding === undefined || binding.canonicalId !== element.id) {
      issues.push(`${element.id} does not resolve to its exact Kuali ported row`);
      continue;
    }
    if (binding.evidence.verifiedAt !== element.verification.verifiedAt
      || binding.evidence.fixtureEvidenceRef !== element.verification.fixtureEvidenceRef
      || binding.evidence.liveReadOnlyEvidenceRef !== element.verification.liveReadOnlyEvidenceRef) {
      issues.push(`${element.id} Kuali port-map evidence drifted`);
    }
  }
  return issues;
}

type BindingInput = z.infer<typeof KualiUiEvidenceBindingInputSchema>;
type Fact = Registry["elements"][number] | Registry["states"][number] | Registry["observations"][number]
  | (Registry["screens"][number] & { screen: Registry["screens"][number]["id"] });
type Evidence = Pick<BindingInput, "evidenceByRef"> & {
  bindingsByRow: ReadonlyMap<string, BindingInput["portBindings"][number]>;
};

function auditFact(fact: Fact, { evidenceByRef, bindingsByRow }: Evidence, issues: string[]) {
  const expectedRows = fact.verification.portMapRows.map(portRowKey);
  for (const row of fact.verification.portMapRows) {
    if (!bindingsByRow.has(portRowKey(row))) {
      issues.push(`${fact.id} references unknown Kuali port-map row ${portRowKey(row)}`);
    }
  }
  const evidenceRefs = [
    [fact.verification.fixtureEvidenceRef, "deterministic-fixture"],
    [fact.verification.liveReadOnlyEvidenceRef, "live-read-only"],
  ] as const;
  for (const [ref, evidenceKind] of evidenceRefs) {
    const manifest = evidenceByRef[ref];
    if (manifest === undefined) {
      issues.push(`${fact.id} is missing Kuali evidence manifest ${ref}`);
      continue;
    }
    if (manifest.evidenceKind !== evidenceKind) issues.push(`${fact.id} ${ref} has the wrong evidence kind`);
    if (manifest.system !== "kuali") issues.push(`${fact.id} ${ref} crosses systems`);
    if (manifest.externalWriteAttempted !== false) issues.push(`${fact.id} ${ref} claims an external write`);
    if (manifest.verifiedAt !== fact.verification.verifiedAt) issues.push(`${fact.id} ${ref} verification date drifted`);
    if (!manifest.screens.includes(fact.screen)) issues.push(`${fact.id} ${ref} omits screen ${fact.screen}`);
    const assertions = manifest.assertions.filter(({ semanticId }) => semanticId === fact.id);
    auditAssertions(fact, { assertions, expectedRows, ref }, issues);
  }
}

function auditAssertions(fact: Fact, evidence: {
  assertions: BindingInput["evidenceByRef"][string]["assertions"];
  expectedRows: string[];
  ref: string;
}, issues: string[]) {
  const { assertions, expectedRows, ref } = evidence;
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
export { KUALI_RRSS_SPACE_ID } from "./rrss-registry-evidence.js";
