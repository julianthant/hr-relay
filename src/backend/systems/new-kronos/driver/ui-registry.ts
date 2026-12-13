import { z } from "zod";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { ScenarioIdSchema } from "../../../../rules/identity/ids.js";
import { UiPortMapRowReferenceSchema } from "../../../../models/ui/contracts.js";
import {
  NEW_KRONOS_EMPLOYEE_SEARCH_SCREEN,
  NEW_KRONOS_SEARCH_CLOSE_BUTTON,
  NEW_KRONOS_SEARCH_GO_TO_BUTTON,
  NEW_KRONOS_SEARCH_GO_TO_TIMECARD_OPTION,
  NEW_KRONOS_SEARCH_NO_RESULTS,
  NEW_KRONOS_SEARCH_NO_RESULTS_TEXT,
  NEW_KRONOS_SEARCH_OPEN_BUTTON,
  NEW_KRONOS_SEARCH_QUERY_FIELD,
  NEW_KRONOS_SEARCH_RESULTS_READY,
  NEW_KRONOS_SEARCH_RESULT_CHECKBOX,
  NEW_KRONOS_SEARCH_RESULT_SLAT,
  NEW_KRONOS_SEARCH_SUBMIT_BUTTON,
  NEW_KRONOS_TIMECARD_DISPLAYED_EID,
  NEW_KRONOS_TIMECARD_EMPLOYEE_ID,
  NEW_KRONOS_TIMECARD_PERIOD_LABEL,
  NEW_KRONOS_TIMECARD_PERIOD_TRIGGER,
  NEW_KRONOS_TIMECARD_RANGE_APPLIED,
  NEW_KRONOS_TIMECARD_RANGE_APPLY_BUTTON,
  NEW_KRONOS_TIMECARD_RANGE_END_FIELD,
  NEW_KRONOS_TIMECARD_RANGE_START_FIELD,
  NEW_KRONOS_TIMECARD_READY,
  NEW_KRONOS_TIMECARD_SCREEN,
  NEW_KRONOS_TIMECARD_SELECT_RANGE_BUTTON,
} from "../../../../models/ui/new-kronos-timecard.js";
import { PREFLIGHT_SCENARIO_MANIFESTS } from "../../../../models/trust/preflight-scenarios.js";
import { NewKronosUiRegistrySchema, NewKronosUiEvidenceBindingInputSchema } from "./registry-schema.js";
import {
  FIXTURE_EVIDENCE,
  LIVE_EVIDENCE,
  SEARCH_SCENARIO,
  TIMECARD_SCENARIO,
  verification,
  timecardElements,
} from "./timecard-elements.js";

export const NEW_KRONOS_TIMECARD_ROUTE = "/timekeeping#/timecard";

export const NEW_KRONOS_PORTAL_FRAME_SELECTOR = 'iframe[name^="portal-frame-"]';

export const NEW_KRONOS_UI_REGISTRY = deepFreeze(NewKronosUiRegistrySchema.parse({
  system: "new-kronos",
  screens: [
    {
      id: NEW_KRONOS_EMPLOYEE_SEARCH_SCREEN,
      system: "new-kronos",
      label: "New Kronos Employee Search panel",
      searchTerms: ["new kronos employee search panel screen"],
      sensitivity: "hr",
      verification: verification(SEARCH_SCENARIO, "navbar.employeeSearchButton()"),
    },
    {
      id: NEW_KRONOS_TIMECARD_SCREEN,
      system: "new-kronos",
      label: "New Kronos employee timecard",
      searchTerms: ["new kronos employee timecard screen"],
      sensitivity: "hr",
      verification: verification(TIMECARD_SCENARIO, "timecard.loadedEmployeeId()"),
    },
  ],
  elements: timecardElements,
  states: [
    {
      id: NEW_KRONOS_SEARCH_RESULTS_READY,
      system: "new-kronos",
      screen: NEW_KRONOS_EMPLOYEE_SEARCH_SCREEN,
      label: "Employee search rendered at least one result row",
      searchTerms: ["new kronos employee search results ready state"],
      sensitivity: "hr",
      evidence: [{ kind: "element", element: NEW_KRONOS_SEARCH_RESULT_SLAT }],

      timeoutMs: 15_000,
      verification: verification(SEARCH_SCENARIO, "search.firstResultSlat()"),
    },
    {
      id: NEW_KRONOS_SEARCH_NO_RESULTS,
      system: "new-kronos",
      screen: NEW_KRONOS_EMPLOYEE_SEARCH_SCREEN,
      label: "Employee search rendered WFD's own no-results sentinel",
      searchTerms: ["new kronos employee search no results state"],
      sensitivity: "restricted",
      evidence: [{ kind: "element", element: NEW_KRONOS_SEARCH_NO_RESULTS_TEXT }],
      timeoutMs: 15_000,
      verification: verification(SEARCH_SCENARIO, "search.noResultsText()"),
    },
    {
      id: NEW_KRONOS_TIMECARD_READY,
      system: "new-kronos",
      screen: NEW_KRONOS_TIMECARD_SCREEN,
      label: "Timecard loaded and identifiable",
      searchTerms: ["new kronos timecard ready state"],
      sensitivity: "restricted",
      evidence: [
        { kind: "route", path: NEW_KRONOS_TIMECARD_ROUTE },
        { kind: "element", element: NEW_KRONOS_TIMECARD_EMPLOYEE_ID },
      ],
      timeoutMs: 45_000,
      verification: verification(TIMECARD_SCENARIO, "timecard.loadedEmployeeId()"),
    },
    {
      id: NEW_KRONOS_TIMECARD_RANGE_APPLIED,
      system: "new-kronos",
      screen: NEW_KRONOS_TIMECARD_SCREEN,
      label: "Timecard showing an explicit custom date range",
      searchTerms: ["new kronos timecard range applied state"],
      sensitivity: "restricted",
      evidence: [{ kind: "parsed-range-label", element: NEW_KRONOS_TIMECARD_PERIOD_LABEL }],
      timeoutMs: 45_000,
      verification: verification(TIMECARD_SCENARIO, "timecard.payPeriodLabel()"),
    },
  ],
  observations: [
    {
      id: NEW_KRONOS_TIMECARD_DISPLAYED_EID,
      system: "new-kronos",
      screen: NEW_KRONOS_TIMECARD_SCREEN,
      label: "Displayed timecard employee id",
      searchTerms: ["authoritative new kronos timecard displayed employee id"],
      sensitivity: "restricted",
      valueType: "eid",
      read: { kind: "element-text", element: NEW_KRONOS_TIMECARD_EMPLOYEE_ID, trim: true, valueType: "eid" },
      authoritativeFor: ["subject"],
      verification: verification(TIMECARD_SCENARIO, "timecard.loadedEmployeeId()"),
    },
  ],
  scenarios: [
    {
      id: SEARCH_SCENARIO,
      kind: "ui-verification",
      title: "New Kronos employee search resolves candidates in either render context",
      system: "new-kronos",
      semanticIds: [
        NEW_KRONOS_SEARCH_OPEN_BUTTON,
        NEW_KRONOS_SEARCH_QUERY_FIELD,
        NEW_KRONOS_SEARCH_SUBMIT_BUTTON,
        NEW_KRONOS_SEARCH_NO_RESULTS_TEXT,
        NEW_KRONOS_SEARCH_RESULT_SLAT,
        NEW_KRONOS_SEARCH_RESULT_CHECKBOX,
        NEW_KRONOS_SEARCH_CLOSE_BUTTON,
        NEW_KRONOS_SEARCH_GO_TO_BUTTON,
        NEW_KRONOS_SEARCH_GO_TO_TIMECARD_OPTION,
        NEW_KRONOS_EMPLOYEE_SEARCH_SCREEN,
        NEW_KRONOS_SEARCH_RESULTS_READY,
        NEW_KRONOS_SEARCH_NO_RESULTS,
      ],
      fixtureEvidenceRef: FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: LIVE_EVIDENCE,
      assertions: ["recipe-resolves", "exactly-one-visible"],
    },
    {
      id: TIMECARD_SCENARIO,
      kind: "ui-verification",
      title: "The New Kronos timecard proves its own subject and its applied window",
      system: "new-kronos",
      semanticIds: [
        NEW_KRONOS_TIMECARD_EMPLOYEE_ID,
        NEW_KRONOS_TIMECARD_PERIOD_TRIGGER,
        NEW_KRONOS_TIMECARD_PERIOD_LABEL,
        NEW_KRONOS_TIMECARD_SELECT_RANGE_BUTTON,
        NEW_KRONOS_TIMECARD_RANGE_START_FIELD,
        NEW_KRONOS_TIMECARD_RANGE_END_FIELD,
        NEW_KRONOS_TIMECARD_RANGE_APPLY_BUTTON,
        NEW_KRONOS_TIMECARD_SCREEN,
        NEW_KRONOS_TIMECARD_READY,
        NEW_KRONOS_TIMECARD_RANGE_APPLIED,
        NEW_KRONOS_TIMECARD_DISPLAYED_EID,
      ],
      fixtureEvidenceRef: FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: LIVE_EVIDENCE,
      assertions: ["recipe-resolves", "exactly-one-visible"],
    },
  ],
}));

export function auditNewKronosUiRegistry(
  registryInput: unknown = NEW_KRONOS_UI_REGISTRY,
): readonly string[] {
  const result = NewKronosUiRegistrySchema.safeParse(registryInput);
  if (!result.success) return result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  const registry = result.data;
  const issues: string[] = [];
  const allIds = [
    ...registry.screens.map(({ id }) => id),
    ...registry.elements.map(({ id }) => id),
    ...registry.states.map(({ id }) => id),
    ...registry.observations.map(({ id }) => id),
  ];
  if (new Set(allIds).size !== allIds.length) {
    issues.push("New Kronos semantic UI ids must be globally unique");
  }
  const searchTerms = [...registry.screens, ...registry.elements, ...registry.states, ...registry.observations]
    .flatMap((fact) => fact.searchTerms.map((term) => term.trim().toLowerCase()));
  if (new Set(searchTerms).size !== searchTerms.length) {
    issues.push("New Kronos search terms must resolve to one canonical id");
  }
  const screens = new Set(registry.screens.map(({ id }) => id));
  const scenarios = new Set(registry.scenarios.map(({ id }) => id));
  const facts = [...registry.screens, ...registry.elements, ...registry.states, ...registry.observations];
  for (const fact of facts) {
    if (fact.system !== "new-kronos") issues.push(`${fact.id} crosses a system boundary`);
    for (const scenario of fact.verification.scenarios) {
      if (!scenarios.has(scenario)) issues.push(`${fact.id} references unknown verification scenario ${scenario}`);
    }
  }
  for (const fact of [...registry.elements, ...registry.states, ...registry.observations]) {
    if (!screens.has(fact.screen)) issues.push(`${fact.id} references an unknown New Kronos screen`);
  }
  auditElements(registry, issues);
  auditObservations(registry, issues);
  const semanticIds = new Set(allIds);
  const referencedScenarios = new Set(facts.flatMap(({ verification: value }) => value.scenarios));
  for (const scenario of registry.scenarios) {
    for (const id of scenario.semanticIds) {
      if (!semanticIds.has(id)) issues.push(`${scenario.id} references unknown New Kronos semantic id ${id}`);
    }
    if (!referencedScenarios.has(scenario.id)) {
      issues.push(`New Kronos verification scenario ${scenario.id} is vacuous`);
    }
  }
  return issues;
}

type Registry = z.infer<typeof NewKronosUiRegistrySchema>;

function auditElements(registry: Registry, issues: string[]) {
  const states = new Map(registry.states.map((state) => [state.id, state]));
  for (const element of registry.elements) {
    for (const state of element.requiredStates) {
      const stateDefinition = states.get(state);
      if (stateDefinition === undefined) issues.push(`${element.id} references unknown state ${state}`);
      else if (stateDefinition.screen !== element.screen) issues.push(`${element.id} required state crosses screens`);
    }

    if (element.effect === "external-commit") {
      issues.push(`${element.id} may not claim the external-commit effect in a read-only store`);
    }
  }
}

function auditObservations(registry: Registry, issues: string[]) {
  const elements = new Map(registry.elements.map((element) => [element.id, element]));
  for (const state of registry.states) {
    for (const evidence of state.evidence) {
      if (evidence.kind !== "route" && !elements.has(evidence.element)) {
        issues.push(`${state.id} references unknown evidence element ${evidence.element}`);
      }
    }
  }
  for (const observation of registry.observations) {
    if (!elements.has(observation.read.element)) {
      issues.push(`${observation.id} reads an unknown New Kronos element`);
    }
  }
  const subjectObservations = registry.observations.filter(({ authoritativeFor }) =>
    authoritativeFor.includes("subject"));
  if (subjectObservations.length !== 1) {
    issues.push("New Kronos must expose exactly one subject-authoritative observation for the timecard read");
  }
  const globalScenarioIds = [
    ...PREFLIGHT_SCENARIO_MANIFESTS.map(({ id }) => ScenarioIdSchema.parse(id)),
    ...registry.scenarios.map(({ id }) => id),
  ];
  if (new Set(globalScenarioIds).size !== globalScenarioIds.length) {
    issues.push("New Kronos UI scenario ids must be globally unique");
  }
}

function portRowKey(row: z.infer<typeof UiPortMapRowReferenceSchema>): string {
  return `${row.system}:${row.legacyKey}`;
}

export function auditNewKronosUiEvidenceBindings(input: unknown): readonly string[] {
  const parsed = NewKronosUiEvidenceBindingInputSchema.safeParse(input);
  if (!parsed.success) return parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  const { evidenceByRef, portBindings } = parsed.data;
  const issues: string[] = [];
  const facts = [
    ...NEW_KRONOS_UI_REGISTRY.screens.map((fact) => ({ ...fact, screen: fact.id })),
    ...NEW_KRONOS_UI_REGISTRY.elements,
    ...NEW_KRONOS_UI_REGISTRY.states,
    ...NEW_KRONOS_UI_REGISTRY.observations,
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
      if (!factsById.has(assertion.semanticId)) {
        issues.push(`${ref} asserts unknown New Kronos semantic id ${assertion.semanticId}`);
      }
    }
  }
  for (const element of NEW_KRONOS_UI_REGISTRY.elements) {
    const binding = bindingsByRow.get(portRowKey({ system: "new-kronos", legacyKey: element.selectorKey }));
    if (binding === undefined || binding.canonicalId !== element.id) {
      issues.push(`${element.id} does not resolve to its exact New Kronos ported row`);
      continue;
    }
    if (binding.evidence.verifiedAt !== element.verification.verifiedAt
      || binding.evidence.fixtureEvidenceRef !== element.verification.fixtureEvidenceRef
      || binding.evidence.liveReadOnlyEvidenceRef !== element.verification.liveReadOnlyEvidenceRef) {
      issues.push(`${element.id} New Kronos port-map evidence drifted`);
    }
  }
  return issues;
}

type BindingInput = z.infer<typeof NewKronosUiEvidenceBindingInputSchema>;
type Fact = Registry["elements"][number] | Registry["states"][number] | Registry["observations"][number]
  | (Registry["screens"][number] & { screen: Registry["screens"][number]["id"] });
type Evidence = Pick<BindingInput, "evidenceByRef"> & {
  bindingsByRow: ReadonlyMap<string, BindingInput["portBindings"][number]>;
};

function auditFact(fact: Fact, { evidenceByRef, bindingsByRow }: Evidence, issues: string[]) {
  const expectedRows = fact.verification.portMapRows.map(portRowKey);
  for (const row of fact.verification.portMapRows) {
    if (!bindingsByRow.has(portRowKey(row))) {
      issues.push(`${fact.id} references unknown New Kronos port-map row ${portRowKey(row)}`);
    }
  }
  const evidenceRefs = [
    [fact.verification.fixtureEvidenceRef, "deterministic-fixture"],
    [fact.verification.liveReadOnlyEvidenceRef, "live-read-only"],
  ] as const;
  for (const [ref, evidenceKind] of evidenceRefs) {
    const manifest = evidenceByRef[ref];
    if (manifest === undefined) {
      issues.push(`${fact.id} is missing New Kronos evidence manifest ${ref}`);
      continue;
    }
    if (manifest.evidenceKind !== evidenceKind) issues.push(`${fact.id} ${ref} has the wrong evidence kind`);
    if (manifest.system !== "new-kronos") issues.push(`${fact.id} ${ref} crosses systems`);
    if (manifest.externalWriteAttempted !== false) issues.push(`${fact.id} ${ref} claims an external write`);
    if (manifest.verifiedAt !== fact.verification.verifiedAt) {
      issues.push(`${fact.id} ${ref} verification date drifted`);
    }
    if (!manifest.screens.includes(fact.screen)) issues.push(`${fact.id} ${ref} omits screen ${fact.screen}`);
    const assertions = manifest.assertions.filter(({ semanticId }) => semanticId === fact.id);
    auditAssertions(fact, { assertions, ref }, expectedRows, issues);
  }
}

function auditAssertions(
  fact: Fact,
  { assertions, ref }: { assertions: BindingInput["evidenceByRef"][string]["assertions"]; ref: string },
  expectedRows: string[],
  issues: string[],
) {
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
