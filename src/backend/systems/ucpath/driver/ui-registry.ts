import {
  UCPATH_SS_SMART_HR_FINDINGS_LIST_READY,
  UCPATH_SS_SMART_HR_FINDINGS_DETAIL_READY,
  UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID,
  UCPATH_SS_SMART_HR_RESULT_EID,
  UCPATH_SS_SMART_HR_RESULT_NAME,
  UCPATH_SS_SMART_HR_RESULT_DRILL_IN,
  UCPATH_SS_SMART_HR_RESULT_COUNTER,
  UCPATH_SS_SMART_HR_RESULTS_VIEW_ALL,
  UCPATH_SS_SMART_HR_DETAIL_REQUESTED,
  UCPATH_SS_SMART_HR_DETAIL_NAME,
  UCPATH_SS_SMART_HR_DETAIL_ACTION,
  UCPATH_SS_SMART_HR_DETAIL_START_DATE,
  UCPATH_SS_SMART_HR_RETURN_TO_LIST,
} from "../../../../models/ui/ucpath-transaction-findings.js";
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
  UiRoleSchema,
  UiSensitivitySchema,
  UiEvidenceReferenceSchema,
  UiPortMapRowReferenceSchema,
  UiVerificationEvidenceManifestSchema,
  UiVerificationScenarioSchema,
  UiVerificationSchema,
} from "../../../../models/ui/contracts.js";
import { PREFLIGHT_SCENARIO_MANIFESTS } from "../../../../models/trust/preflight-scenarios.js";
import { UCPATH_PERSON_ORG_ROWS } from "./person-org-ui-registry.js";
import { UCPATH_SMART_HR_TEMPLATE_ROWS } from "./smart-hr-template-ui-registry.js";
import { UCPATH_SMART_HR_SEARCH_ROWS } from "./smart-hr-search-ui-registry.js";
import { UCPATH_SMART_HR_RECEIPT_ROWS } from "./smart-hr-receipt-ui-registry.js";
import { UiObservationAuthoritySchema, UiObservationValueTypeSchema } from "../../../../models/ui/driver.js";

const SelectorKeySchema = z.string().regex(/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*\(\)$/);
const UiPortContextSchema = z.enum([
  "search-results-view-toggle",
  "employment-instances-view-toggle",
  // The shared Empl ID source key binds Page B and the SS Smart HR search; scope each control separately.
  "smart-hr-wizard-details",
  "ss-smart-hr-search",
]);

const LocatorRecipeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("role"),
    role: z.enum(["textbox", "link", "button"]),
    name: z.string().min(1),
    exact: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("css"), selector: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("view-toggle"),
    headerSelector: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("indexed-css"),
    selectorPrefix: z.string().min(1),
    selectorSuffix: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("css-fallback"),
    selectors: z.array(z.string().min(1)).min(2),
  }),
]);

const StateEvidenceRuleSchema = z.strictObject({
  kind: z.literal("visible"),
  element: ElementIdSchema,
});

const ObservationRecipeSchema = z.strictObject({
  kind: z.literal("element-text"),
  element: ElementIdSchema,
  valueType: UiObservationValueTypeSchema,
});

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
  valueType: z.enum([...UiObservationValueTypeSchema.options, "rows", "none"]),
  scope: z.enum(["page", "content-frame"]),
  locator: LocatorRecipeSchema,
  requiredStates: z.array(PageStateIdSchema),
  verification: UiVerificationSchema,
  selectorKey: SelectorKeySchema,
  portContext: UiPortContextSchema.optional(),
  supersedes: z.array(ElementIdSchema),
});

const PageStateDefinitionSchema = z.strictObject({
  id: PageStateIdSchema,
  system: BrowserSystemIdSchema,
  screen: ScreenIdSchema,
  label: z.string().min(1),
  searchTerms: z.array(z.string().min(1)).min(1),
  sensitivity: UiSensitivitySchema,
  evidence: z.array(StateEvidenceRuleSchema).min(1),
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
  valueType: UiObservationValueTypeSchema,
  read: ObservationRecipeSchema,
  authoritativeFor: z.array(UiObservationAuthoritySchema).min(1),
  verification: UiVerificationSchema,
});

const DriverRootRecipeSchema = z.strictObject({
  kind: z.literal("content-frame"),
  selector: z.literal("#main_target_win0"),
  verification: UiVerificationSchema,
  selectorKey: SelectorKeySchema,
});

const UiRegistrySchema = z.strictObject({
  system: BrowserSystemIdSchema,
  root: DriverRootRecipeSchema,
  screens: z.array(ScreenDefinitionSchema).min(1),
  elements: z.array(ElementDefinitionSchema).min(1),
  states: z.array(PageStateDefinitionSchema).min(1),
  observations: z.array(ObservationDefinitionSchema).min(1),
  scenarios: z.array(UiVerificationScenarioSchema).min(1),
});

const UiRegistryPortBindingSchema = z.union([
  z.strictObject({
    system: BrowserSystemIdSchema,
    legacyKey: z.string().min(1),
    disposition: z.literal("ported"),
    semanticKind: z.literal("element"),
    canonicalId: ElementIdSchema,
    evidence: z.strictObject({
      verifiedAt: DateOnlySchema,
      fixtureEvidenceRef: UiEvidenceReferenceSchema,
      liveReadOnlyEvidenceRef: UiEvidenceReferenceSchema,
    }),
  }),
  z.strictObject({
    system: BrowserSystemIdSchema,
    legacyKey: z.string().min(1),
    disposition: z.literal("ported"),
    semanticKind: z.literal("element"),
    canonicalBindings: z.array(z.strictObject({
      context: UiPortContextSchema,
      canonicalId: ElementIdSchema,
    })).min(2),
    evidence: z.strictObject({
      verifiedAt: DateOnlySchema,
      fixtureEvidenceRef: UiEvidenceReferenceSchema,
      liveReadOnlyEvidenceRef: UiEvidenceReferenceSchema,
    }),
  }),
  z.strictObject({
    system: BrowserSystemIdSchema,
    legacyKey: z.string().min(1),
    disposition: z.literal("driver-internal"),
    semanticKind: z.literal("driver-internal"),
  }),
]);

const UiEvidenceBindingInputSchema = z.strictObject({
  evidenceByRef: z.record(UiEvidenceReferenceSchema, UiVerificationEvidenceManifestSchema),
  portBindings: z.array(UiRegistryPortBindingSchema),
});

const pendingFindingsProvenance = {
  status: "pending-live-verification",
  source: { kind: "operator-supplied-anchor-observation", observedAt: "2026-11-02" },
  matchCount: "unconfirmed", visibility: "unconfirmed",
} as const;
const PendingFindingsProvenanceSchema = z.strictObject({
  status: z.literal("pending-live-verification"),
  source: z.strictObject({ kind: z.literal("operator-supplied-anchor-observation"), observedAt: DateOnlySchema }),
  matchCount: z.literal("unconfirmed"), visibility: z.literal("unconfirmed"),
});
const PendingFindingLocatorSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("css"), selector: z.string().min(1) }),
  z.strictObject({ kind: z.literal("role"), role: z.literal("link"), name: z.string().min(1), exact: z.literal(true) }),
  z.strictObject({ kind: z.literal("indexed-css"), selectorPrefix: z.string().min(1), selectorSuffix: z.string().min(1) }),
  z.strictObject({ kind: z.literal("text-pattern"), pattern: z.string().min(1) }),
]);

// Supplied anchors are candidates; no live match-count or visibility certification was captured.
export const UCPATH_PENDING_FINDINGS_RECIPES = deepFreeze(z.strictObject({
  provenance: PendingFindingsProvenanceSchema,
  elements: z.array(z.strictObject({
    id: ElementIdSchema, label: z.string().min(1), locator: PendingFindingLocatorSchema,
    provenance: PendingFindingsProvenanceSchema,
  })).length(11),
  states: z.array(z.strictObject({
    id: PageStateIdSchema, element: ElementIdSchema, timeoutMs: z.literal(45_000),
    provenance: PendingFindingsProvenanceSchema,
  })).length(2),
}).parse({
  provenance: pendingFindingsProvenance,
  elements: [
  { id: UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID, label: "Finding transaction ID", locator: { kind: "indexed-css", selectorPrefix: '[id="PTS_CFG_CL_RSLT_NUI_SRCH0$11$$', selectorSuffix: '"]' } },
  { id: UCPATH_SS_SMART_HR_RESULT_EID, label: "Finding employee ID", locator: { kind: "indexed-css", selectorPrefix: '[id="PTS_CFG_CL_RSLT_NUI_SRCH3$14$$', selectorSuffix: '"]' } },
  { id: UCPATH_SS_SMART_HR_RESULT_NAME, label: "Finding employee name", locator: { kind: "indexed-css", selectorPrefix: '[id="PTS_CFG_CL_RSLT_NUI_SRCH2$13$$', selectorSuffix: '"]' } },
  { id: UCPATH_SS_SMART_HR_RESULT_DRILL_IN, label: "Finding drill-in", locator: { kind: "indexed-css", selectorPrefix: '[id="PTS_CFG_CL_RSLT_PTS_DRILLIN$40$$', selectorSuffix: '"]' } },
  { id: UCPATH_SS_SMART_HR_RESULT_COUNTER, label: "Finding result counter", locator: { kind: "text-pattern", pattern: "^\\d+-\\d+ of \\d+$" } },
  { id: UCPATH_SS_SMART_HR_RESULTS_VIEW_ALL, label: "Finding View All", locator: { kind: "role", role: "link", name: "View All", exact: true } },
  { id: UCPATH_SS_SMART_HR_DETAIL_REQUESTED, label: "Finding Requested", locator: { kind: "css", selector: "#UC_SS_TRANSACT_DTTM_CREATED" } },
  { id: UCPATH_SS_SMART_HR_DETAIL_NAME, label: "Finding detail name", locator: { kind: "css", selector: '[id="NAME$span$0"]' } },
  { id: UCPATH_SS_SMART_HR_DETAIL_ACTION, label: "Finding detail action", locator: { kind: "css", selector: '[id="UC_SS_TBH_VW_ACTION$0"]' } },
  { id: UCPATH_SS_SMART_HR_DETAIL_START_DATE, label: "Finding detail Start Date", locator: { kind: "css", selector: '[id="UC_SS_TBH_VW_START_DT$0"]' } },
  { id: UCPATH_SS_SMART_HR_RETURN_TO_LIST, label: "Finding return to list", locator: { kind: "css", selector: '[id="#ICList"]' } },
].map(({ id, label, locator }) => ({ id, label, locator, provenance: pendingFindingsProvenance })),
  states: [
    { id: UCPATH_SS_SMART_HR_FINDINGS_LIST_READY, element: UCPATH_SS_SMART_HR_RESULT_COUNTER, timeoutMs: 45_000, provenance: pendingFindingsProvenance },
    { id: UCPATH_SS_SMART_HR_FINDINGS_DETAIL_READY, element: UCPATH_SS_SMART_HR_DETAIL_REQUESTED, timeoutMs: 45_000, provenance: pendingFindingsProvenance },
  ],
}));

export const UCPATH_UI_REGISTRY = deepFreeze(UiRegistrySchema.parse({
  system: "ucpath",
  root: UCPATH_PERSON_ORG_ROWS.root,
  screens: [
    ...UCPATH_PERSON_ORG_ROWS.screens,
    ...UCPATH_SMART_HR_RECEIPT_ROWS.screens,
    ...UCPATH_SMART_HR_TEMPLATE_ROWS.screens,
    ...UCPATH_SMART_HR_SEARCH_ROWS.screens,
  ],
  elements: [
    ...UCPATH_PERSON_ORG_ROWS.elements,
    ...UCPATH_SMART_HR_RECEIPT_ROWS.elements,
    ...UCPATH_SMART_HR_TEMPLATE_ROWS.elements,
    ...UCPATH_SMART_HR_SEARCH_ROWS.elements,
  ],
  states: [
    ...UCPATH_PERSON_ORG_ROWS.states,
    ...UCPATH_SMART_HR_RECEIPT_ROWS.states,
    ...UCPATH_SMART_HR_TEMPLATE_ROWS.states,
    ...UCPATH_SMART_HR_SEARCH_ROWS.states,
  ],
  observations: [
    ...UCPATH_PERSON_ORG_ROWS.observations,
    ...UCPATH_SMART_HR_RECEIPT_ROWS.observations,
  ],
  scenarios: [
    ...UCPATH_PERSON_ORG_ROWS.scenarios,
    ...UCPATH_SMART_HR_RECEIPT_ROWS.scenarios,
    ...UCPATH_SMART_HR_TEMPLATE_ROWS.scenarios,
    ...UCPATH_SMART_HR_SEARCH_ROWS.scenarios,
  ],
}));

export function auditUcpathUiRegistry(registryInput: unknown = UCPATH_UI_REGISTRY): readonly string[] {
  const result = UiRegistrySchema.safeParse(registryInput);
  if (!result.success) return result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  const registry = result.data;
  const issues: string[] = [];
  const allIds = [
    ...registry.screens.map(({ id }) => id),
    ...registry.elements.map(({ id }) => id),
    ...registry.states.map(({ id }) => id),
    ...registry.observations.map(({ id }) => id),
  ];
  if (new Set(allIds).size !== allIds.length) issues.push("semantic UI ids must be globally unique");
  const terms = [...registry.screens, ...registry.elements, ...registry.states, ...registry.observations]
    .flatMap((definition) => definition.searchTerms.map((term) => term.trim().toLowerCase()));
  if (new Set(terms).size !== terms.length) issues.push("search terms must resolve to one canonical id");
  const screens = new Set(registry.screens.map(({ id }) => id));
  const elements = new Map(registry.elements.map((element) => [element.id, element]));
  const states = new Map(registry.states.map((state) => [state.id, state]));
  const scenarios = new Set(registry.scenarios.map(({ id }) => id));
  const definitions = [...registry.screens, ...registry.elements, ...registry.states, ...registry.observations];
  for (const definition of definitions) {
    if (definition.system !== registry.system) issues.push(`${definition.id} crosses a system boundary`);
    for (const scenario of definition.verification.scenarios) {
      if (!scenarios.has(scenario)) issues.push(`${definition.id} references unknown verification scenario ${scenario}`);
    }
  }
  for (const definition of [...registry.elements, ...registry.states, ...registry.observations]) {
    if (!screens.has(definition.screen)) issues.push(`${definition.id} references an unknown screen`);
  }
  for (const scenario of registry.root.verification.scenarios) {
    if (!scenarios.has(scenario)) issues.push(`driver root references unknown verification scenario ${scenario}`);
  }
  for (const element of registry.elements) {
    for (const state of element.requiredStates) {
      const stateDefinition = states.get(state);
      if (!stateDefinition) issues.push(`${element.id} references unknown state ${state}`);
      else if (stateDefinition.screen !== element.screen) issues.push(`${element.id} required state crosses screens`);
    }
    for (const superseded of element.supersedes) {
      if (!elements.has(superseded)) issues.push(`${element.id} supersedes unknown element ${superseded}`);
      if (superseded === element.id) issues.push(`${element.id} cannot supersede itself`);
    }
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  function visitSupersedes(id: string): void {
    if (visiting.has(id)) {
      issues.push(`supersedes cycle includes ${id}`);
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    const element = registry.elements.find((candidate) => candidate.id === id);
    for (const superseded of element?.supersedes ?? []) visitSupersedes(superseded);
    visiting.delete(id);
    visited.add(id);
  }
  for (const element of registry.elements) visitSupersedes(element.id);
  for (const state of registry.states) {
    for (const evidence of state.evidence) {
      const element = elements.get(evidence.element);
      if (!element) issues.push(`${state.id} references unknown evidence element ${evidence.element}`);
      else if (element.screen !== state.screen) issues.push(`${state.id} evidence crosses screens`);
    }
  }
  for (const observation of registry.observations) {
    const element = elements.get(observation.read.element);
    if (!element) issues.push(`${observation.id} reads an unknown element`);
    else if (element.screen !== observation.screen) issues.push(`${observation.id} reads across screens`);
  }
  const globalScenarioIds = [
    ...PREFLIGHT_SCENARIO_MANIFESTS.map(({ id }) => ScenarioIdSchema.parse(id)),
    ...registry.scenarios.map(({ id }) => id),
  ];
  if (new Set(globalScenarioIds).size !== globalScenarioIds.length) issues.push("UI scenario ids must be globally unique");
  const semanticIds = new Set(allIds);
  for (const scenario of registry.scenarios) {
    if (scenario.system !== registry.system) issues.push(`${scenario.id} crosses a system boundary`);
    for (const id of scenario.semanticIds) {
      if (!semanticIds.has(id)) issues.push(`${scenario.id} references unknown semantic id ${id}`);
    }
  }
  const referencedScenarios = new Set([
    ...registry.root.verification.scenarios,
    ...registry.screens.flatMap(({ verification: value }) => value.scenarios),
    ...registry.elements.flatMap(({ verification: value }) => value.scenarios),
    ...registry.states.flatMap(({ verification: value }) => value.scenarios),
    ...registry.observations.flatMap(({ verification: value }) => value.scenarios),
  ]);
  for (const scenario of registry.scenarios) {
    if (!referencedScenarios.has(scenario.id)) issues.push(`verification scenario ${scenario.id} is vacuous`);
  }
  return issues;
}

function portRowKey(row: z.infer<typeof UiPortMapRowReferenceSchema>): string {
  return `${row.system}:${row.legacyKey}`;
}

export function auditUcpathUiEvidenceBindings(input: unknown): readonly string[] {
  const parsed = UiEvidenceBindingInputSchema.safeParse(input);
  if (!parsed.success) return parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  const { evidenceByRef, portBindings } = parsed.data;
  const issues: string[] = [];
  const facts = [
    ...UCPATH_UI_REGISTRY.screens.map((fact) => ({ ...fact, screen: fact.id })),
    ...UCPATH_UI_REGISTRY.elements,
    ...UCPATH_UI_REGISTRY.states,
    ...UCPATH_UI_REGISTRY.observations,
  ];
  const factsById = new Map(facts.map((fact) => [fact.id, fact]));
  const bindingsByRow = new Map(portBindings.map((binding) => [
    portRowKey({ system: binding.system, legacyKey: binding.legacyKey }),
    binding,
  ]));

  for (const fact of facts) {
    const expectedRows = fact.verification.portMapRows.map(portRowKey);
    for (const row of fact.verification.portMapRows) {
      if (!bindingsByRow.has(portRowKey(row))) issues.push(`${fact.id} references unknown port-map row ${portRowKey(row)}`);
    }
    const evidenceRefs = [
      [fact.verification.fixtureEvidenceRef, "deterministic-fixture"],
      [fact.verification.liveReadOnlyEvidenceRef, "live-read-only"],
    ] as const;
    for (const [ref, evidenceKind] of evidenceRefs) {
      const manifest = evidenceByRef[ref];
      if (!manifest) {
        issues.push(`${fact.id} is missing evidence manifest ${ref}`);
        continue;
      }
      if (manifest.evidenceKind !== evidenceKind) issues.push(`${fact.id} ${ref} has the wrong evidence kind`);
      if (manifest.system !== fact.system) issues.push(`${fact.id} ${ref} crosses systems`);
      if (manifest.verifiedAt !== fact.verification.verifiedAt) issues.push(`${fact.id} ${ref} verification date drifted`);
      if (!manifest.screens.includes(fact.screen)) issues.push(`${fact.id} ${ref} omits screen ${fact.screen}`);
      const assertions = manifest.assertions.filter(({ semanticId }) => semanticId === fact.id);
      if (assertions.length !== 1) issues.push(`${fact.id} ${ref} must have exactly one evidence assertion`);
      for (const assertion of assertions) {
        if (assertion.screen !== fact.screen) issues.push(`${fact.id} ${ref} assertion screen drifted`);
        if (!fact.verification.scenarios.includes(assertion.scenarioId)) {
          issues.push(`${fact.id} ${ref} assertion scenario drifted`);
        }
        const assertionRows = assertion.portMapRows.map(portRowKey);
        if (JSON.stringify(assertionRows) !== JSON.stringify(expectedRows)) {
          issues.push(`${fact.id} ${ref} assertion port-map rows drifted`);
        }
      }
    }
  }
  for (const [ref, manifest] of Object.entries(evidenceByRef)) {
    for (const assertion of manifest.assertions) {
      if (!factsById.has(assertion.semanticId)) issues.push(`${ref} asserts unknown semantic id ${assertion.semanticId}`);
    }
  }

  const rootBinding = bindingsByRow.get(portRowKey({ system: "ucpath", legacyKey: UCPATH_UI_REGISTRY.root.selectorKey }));
  if (!rootBinding || rootBinding.disposition !== "driver-internal") {
    issues.push("UCPath driver root must resolve to its driver-internal port-map row");
  }
  for (const element of UCPATH_UI_REGISTRY.elements) {
    const binding = bindingsByRow.get(portRowKey({ system: element.system, legacyKey: element.selectorKey }));
    const canonicalIds = binding?.disposition === "ported"
      ? "canonicalBindings" in binding
        ? binding.canonicalBindings.map(({ canonicalId }) => canonicalId)
        : [binding.canonicalId]
      : [];
    if (!binding || binding.disposition !== "ported" || !canonicalIds.includes(element.id)) {
      issues.push(`${element.id} does not resolve to its exact ported row`);
      continue;
    }
    if ("canonicalBindings" in binding) {
      const contextualBinding = binding.canonicalBindings.find(({ canonicalId }) => canonicalId === element.id);
      if (contextualBinding?.context !== element.portContext) {
        issues.push(`${element.id} contextual port binding drifted`);
      }
    } else if (element.portContext !== undefined) {
      issues.push(`${element.id} declares a context on a non-contextual port row`);
    }
    if (binding.evidence.verifiedAt !== element.verification.verifiedAt
      || binding.evidence.fixtureEvidenceRef !== element.verification.fixtureEvidenceRef
      || binding.evidence.liveReadOnlyEvidenceRef !== element.verification.liveReadOnlyEvidenceRef) {
      issues.push(`${element.id} port-map evidence drifted`);
    }
  }
  return issues;
}


export { UCPATH_PERSON_ORG_DETAIL_RECIPE } from "./ui-person-org-detail.js";

export const UCPATH_PENDING_READ_RECIPES = Object.freeze(z.strictObject({
  status: z.literal("pending-live-verification"),
  frame: z.string(), searchType: z.string(), parameter: z.string(), load: z.string(),
  resultCode: z.string(), ssn: z.string(), firstName: z.string(), lastName: z.string(), dob: z.string(),
  prompt: z.string(), search: z.string(), results: z.string(), dialog: z.string(), dialogMessage: z.string(), nextResult: z.string(), mask: z.string(),
}).parse({
  status: "pending-live-verification", frame: "#main_target_win0",
  searchType: "#HCR_SM_PARM_VW_SM_TYPE", parameter: "#HCR_SM_PARM_VW_SM_PARM_CD", load: "#PTS_CFG_CL_WRK_PTS_SRCH_BTN",
  resultCode: '[id="DERIVED_HCR_SM_SM_RSLT_CD"]', ssn: '[id="DERIVED_HCR_SM_SM_CHAR_INPUT$0"]',
  firstName: '[id="DERIVED_HCR_SM_SM_CHAR_INPUT$1"]', lastName: '[id="DERIVED_HCR_SM_SM_CHAR_INPUT$2"]', dob: '[id="DERIVED_HCR_SM_SM_DATE_INPUT$3"]',
  prompt: '[id="DERIVED_HCR_SM_SM_CHAR_INPUT$prompt$0"]', search: "#DERIVED_HCR_SM_SM_SEARCH_BTN",
  results: 'table[id^="l0PERSON$"] span[id^="EMPLID$"]', dialog: '[id="#ICOK"]', dialogMessage: "[id^=ptModContainer], [id^=ptMod], [role=dialog], .ps-modal", nextResult: 'a[id*="hnext"], a[id*="PSNEXT"]', mask: "#pt_modalMask, .ps_modalmask",
}));

// Candidate recipes remain outside the verified registry until live read-only acceptance.
export const UCPATH_PENDING_CONTACT_RECIPES = deepFreeze({
  status: "pending-live-verification",
  path: "/psc/ucphrprd/EMPLOYEE/HRMS/c/ADMINISTER_WORKFORCE_(GBL).EMERGENCY_CONTACT.GBL?NavColl=true&uc_deep_link=1",
  searchEid: "#PERALL_SEC_SRCH_EMPLID",
  displayedEid: "#PERSON_NPC_VW_EMPLID",
  displayedName: "#PERSON_NAME_NAME",
  grid: '[id="$ICField2$scrolli$0"]',
  names: '[id="$ICField2$scrolli$0"] input[id^="EMERGENCY_CNTCT_CONTACT_NAME$"]',
  viewToggle: '[id="$ICField2$scrolli$0"] :is(a, span.PSHEADERHYPERLINKD)',
  counter: '[id="$ICField2$scrolli$0"] span.PSGRIDCOUNTER',
  busy: "#WAIT_win0",
  save: '[id="#ICSave"]',
  rowFields: {
    name: "EMERGENCY_CNTCT_CONTACT_NAME",
    relationship: "EMERGENCY_CNTCT_RELATIONSHIP",
    primary: "EMERGENCY_CNTCT_PRIMARY_CONTACT",
    phone: "EMERGENCY_CNTCT_PHONE",
    sameAddressAsEmployee: "EMERGENCY_CNTCT_SAME_ADDRESS_EMPL",
    editAddress: "DERIVED_ADDR_UPDATE_ADDRESS",
  },
  addressFields: [
    ["address1", "Address 1"], ["address2", "Address 2"], ["city", "City"],
    ["state", "State"], ["postalCode", "Postal"],
  ] as const,
  countryDisplay: 'span[id^="DERIVED_ADDRESS_COUNTRY$"]',
  readOnlyControls: {
    address3: "#DERIVED_ADDRESS_ADDRESS3",
    county: "#DERIVED_ADDRESS_COUNTY",
    samePhoneAsEmployee: 'input[id^="EMERGENCY_CNTCT_SAME_PHONE_EMPL$"][type="checkbox"]',
  },
});
