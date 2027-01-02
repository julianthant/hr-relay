import { z } from "zod";
import { CrmReadOnboardingResults } from "../../../../models/systems/crm/read-onboarding-results.js";
import { CrmVerifyOnboardingRecord } from "../../../../models/systems/crm/verify-onboarding-record.js";
import { CrmDiscoveryOutputSchema } from "../../../../models/systems/crm/search-onboarding-records.js";
import { SearchPersonOrg } from "../../../../models/systems/ucpath/search-person-org.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { PersonLookupInput } from "../../../../models/workflows/person-lookup/input.js";
import {
  ActiveStatusOutcomeSchema, ReadActiveStatus, PersonLookupUcpathStateSchema,
} from "../../../../models/workflows/person-lookup/read-active-status.js";
import { ResolvedIdentitySchema } from "../../../../models/workflows/person-lookup/read-resolved-identity.js";
import { derivePersonLookupOutcome, recoveryFailure, typedPersonLookupOutcome } from "../../../../rules/matching/person-lookup.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { WorkflowAuthor, WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineStep, defineStepEntries, inheritStepProof } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep, requireFact } from "../../../../workflow-kit/workflow.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { buildCrossVerify } from "../cross-verify/step.js";
import { buildSearching } from "../searching/step.js";

export const RECOVERY_NODE = "crm-only-recovery";
export const ACTIVE_STATUS_NODE = "active-status";

const ActiveStatusFactsSchema = z.strictObject({
  state: ActiveStatusOutcomeSchema.shape.state.extract(["active", "inactive"]), hrStatus: z.string().nullable(), startDate: z.string().nullable(), endDate: z.string().nullable(),
  terminationReason: z.string().nullable(), ucpath: PersonLookupUcpathStateSchema,
});

function repeatedFormsMatch(
  identity: z.output<typeof ResolvedIdentitySchema>, repeated: z.output<typeof CrmReadOnboardingResults.output> | undefined,
) {
  const records = repeated?.records;
  return records !== undefined && records.length > 1
    && new Set(records.map(record => record.recordId)).size === records.length
    && records.every(record => record.emplId === identity.recoveryEid)
    && canonicalJsonStringify(records) === canonicalJsonStringify(identity.unselectedCrmRecords);
}

function requireVerifiedRecovery(
  identity: z.output<typeof ResolvedIdentitySchema>, verified: z.output<typeof CrmDiscoveryOutputSchema> | undefined,
  repeated: z.output<typeof CrmReadOnboardingResults.output> | undefined, asserted: readonly string[] | undefined,
) {
  const { recoveryEid, crmRecord, unselectedCrmRecords } = identity;
  if (recoveryEid === null) return;
  if (unselectedCrmRecords !== null || repeated !== undefined) {
    if (crmRecord !== null || verified !== undefined || !repeatedFormsMatch(identity, repeated)) {
      throw new TaskError(CrmReadOnboardingResults.id, "PERSON_LOOKUP_CRM_RESULTS_CHANGED", "CRM results changed before capture.");
    }
    return;
  }
  if (crmRecord === null) {
    if (verified === undefined && asserted?.includes("crm-identity") && identity.crmIdentity?.emplId === recoveryEid) return;
    throw new TaskError(CrmVerifyOnboardingRecord.id, "PERSON_LOOKUP_CRM_CHECK_FAILED", "CRM check failed.");
  }
  const failure = recoveryFailure(identity, verified);
  if (failure !== undefined) throw new TaskError(CrmVerifyOnboardingRecord.id, failure.code, failure.reason);
}

export const ACTIVE_STATUS_MANUAL: StepManualDeclaration = {
  form: {
    fields: [
      { key: "state", label: "Status", kind: "enum", values: ["active", "inactive"], replaces: { nodeId: ACTIVE_STATUS_NODE, path: "state" } },
      { key: "hrStatus", label: "HR status", kind: "text", optional: true, replaces: { nodeId: ACTIVE_STATUS_NODE, path: "details.hrStatus" } },
      { key: "startDate", label: "Start date", kind: "us-date", optional: true, replaces: { nodeId: ACTIVE_STATUS_NODE, path: "details.startDate" } },
      { key: "endDate", label: "End date", kind: "us-date", optional: true, replaces: { nodeId: ACTIVE_STATUS_NODE, path: "details.endDate" } },
      { key: "terminationReason", label: "Termination reason", kind: "text", optional: true, replaces: { nodeId: ACTIVE_STATUS_NODE, path: "details.terminationReason" } },
      { key: "ucpath", label: "Found in UCPath", kind: "enum", values: ["Found", "Not found"], replaces: { nodeId: ACTIVE_STATUS_NODE, path: "details.ucpath" } },
    ],
  },
  produces: {
    [ACTIVE_STATUS_NODE]: ({ facts, scope }) => {
      const identity = ResolvedIdentitySchema.parse(scope.outputs["crm-identity"] ?? scope.outputs["search-identity"]);
      const verifiedCrm = CrmDiscoveryOutputSchema.optional().parse(scope.outputs["crm-selected-record"]);
      requireVerifiedRecovery(identity, verifiedCrm, CrmReadOnboardingResults.output.optional().parse(scope.outputs["crm-results"]), scope.asserted);
      return typedPersonLookupOutcome({
        input: PersonLookupInput.parse(scope.input), identity,
        verifiedCrm,
      }, ActiveStatusFactsSchema.parse(facts));
    },
  },
  skips: [RECOVERY_NODE],
};

export const ACTIVE_STATUS_STEP = Object.freeze({
  ...defineWorkflowStep({ key: "active-status", label: "Read employment status" }),
  description: "Determine employment status and read department and termination details when applicable.",
  system: "local",
  manual: ACTIVE_STATUS_MANUAL,
  operatorFields: [
    {
      label: "Employment status", example: "Active", display: {
        cases: [
          { value: "active", text: "Active" }, { value: "inactive", text: "Inactive" }, { value: "crm-only", text: "CRM only" },
          { value: "multiple-matches", text: "Multiple matches" }, { value: "not-found", text: "Not found" },
          { value: "undetermined", text: "Undetermined" }, { value: "found", text: "Found" }, { value: "not-found-in-ucpath", text: "Not found in UCPath" },
        ]
      }, sources: [{ nodeId: "active-status", kind: "output", fieldPath: "state" }]
    },
    { label: "HDH department", example: "Yes", display: { cases: [{ value: true, text: "Yes" }, { value: false, text: "No" }] }, sources: [{ nodeId: "active-status", kind: "output", fieldPath: "hdh" }] },
    ...[["details.department", "Department", "CAMPUS DINING OPERATIONS"], ["details.endDate", "End date", "4/25/2031"], ["details.terminationReason", "Termination reason", "Appointment ended"]].map(([fieldPath, label, example]) => ({
      label, example,
      sources: [{ nodeId: "active-status", kind: "output" as const, fieldPath }]
    })),
    ...[["details.ucpath", "UCPath", "Found"], ["details.crm", "CRM", "Not checked"]].map(([fieldPath, label, example]) => ({
      label, example, visibility: "logs" as const,
      sources: [{ nodeId: "active-status", kind: "output" as const, fieldPath }]
    })),
    { label: "Status note", visibility: "logs", sources: [{ nodeId: "active-status", kind: "output", fieldPath: "reason" }] },
  ],
  review: {
    when: [{ mode: ["search"] }],
    pages: [
      {
        id: "person-org-detail",
        title: "Person Organizational Summary detail",
        mode: "Read only",
        nodeIds: ["crm-only-recovery", "active-status"],
        lines: [
          { id: "recover-ucpath", kind: "action", text: "When only CRM finds the person, searches UCPath by the CRM employee ID.", nodeIds: ["crm-only-recovery"] }
        ],
        fields: [
          {
            id: "employment-status",
            operatorField: "Employment status",
            source: {
              origin: "UCPath and CRM",
              detail: "Status derived from the resolved identity and verified records.",
              chain: [
                {
                  label: "UCPath identity",
                  detail: "Read and confirm the UCPath person.",
                  read: { stepKey: "searching", page: "Person Organizational Summary detail", field: "Employee ID" }
                },
                {
                  label: "CRM identity",
                  detail: "A verified CRM record can supply the employee ID for a recovery search.",
                  read: { stepKey: "cross-verify", page: "CRM onboarding record", field: "Employee ID" }
                }
              ],
              read: { stepKey: "active-status", page: "Person Organizational Summary detail", field: "Employment status" }
            }
          },
          {
            id: "hdh-department",
            when: [{ "employment-status": ["active", "inactive", "undetermined"] }],
            operatorField: "HDH department",
            source: {
              origin: "UCPath",
              detail: "Whether the selected department is HDH.",
              chain: [],
              read: { stepKey: "active-status", page: "Person Organizational Summary detail", field: "HDH department" }
            }
          },
          {
            id: "department",
            when: [{ "employment-status": ["active", "inactive", "crm-only", "undetermined"] }],
            operatorField: "Department",
            source: {
              origin: "UCPath",
              detail: "Department from the employment details.",
              chain: [],
              read: { stepKey: "active-status", page: "Person Organizational Summary detail", field: "Department" }
            }
          },
          {
            id: "end-date",
            when: [{ "employment-status": ["inactive"] }],
            operatorField: "End date",
            source: {
              origin: "UCPath",
              detail: "End date from the employment details, when present.",
              chain: [],
              read: { stepKey: "active-status", page: "Person Organizational Summary detail", field: "End date" }
            }
          },
          {
            id: "termination-reason",
            when: [{ "employment-status": ["inactive"] }],
            operatorField: "Termination reason",
            source: {
              origin: "UCPath",
              detail: "Termination reason from the employment details, when present.",
              chain: [],
              read: { stepKey: "active-status", page: "Person Organizational Summary detail", field: "Termination reason" }
            }
          }
        ]
      }
    ],
    branchLabels: [],
    decisions: [
      {
        id: "employment-status",
        label: "Employment status",
        reads: { nodeId: "active-status", fieldPath: "state" },
        nodeIds: ["crm-only-recovery", "active-status"],
        initial: "active",
        outcomes: [
          { value: "active", then: "The run's outcome is Active." },
          { value: "inactive", then: "The run's outcome is Inactive." },
          { value: "crm-only", then: "The run's outcome is CRM only." },
          { value: "multiple-matches", then: "The run's outcome is Multiple matches." },
          { value: "not-found", then: "The run's outcome is Not found." },
          { value: "undetermined", then: "The run's outcome is Undetermined." }
        ]
      }
    ]
  } as const,
} as const);

const activeStatusEntries = defineStepEntries(ACTIVE_STATUS_STEP);

export const recoveryNode = activeStatusEntries.task(RECOVERY_NODE, SearchPersonOrg, {
  replay: "checkpoint",
  when: { kind: "is-present", of: { from: "node", nodeId: "crm-identity", path: "recoveryEid" } }
});

export const activeStatusNode = activeStatusEntries.task(ACTIVE_STATUS_NODE, ReadActiveStatus, {
  replay: "always-rerun",
  when: { kind: "equals", of: { from: "input", path: "mode" }, value: "search" }
});

export function buildActiveStatus(author: WorkflowAuthor<typeof PersonLookupInput>, search: ReturnType<typeof buildSearching>, crossverify: ReturnType<typeof buildCrossVerify>) {
  const { task, result } = author;
  const { matching, initial } = search;
  const { identity, selectedRecord, crmResults } = crossverify;
  const recovery = task(recoveryNode, [identity, selectedRecord, crmResults], ({ outputs, asserted }) => {
    const resolved = requireFact(outputs["crm-identity"], "crm-identity", "recoveryEid");
    requireVerifiedRecovery(resolved, outputs["crm-selected-record"], outputs["crm-results"], asserted);
    const emplId = requireFact(resolved.recoveryEid, "crm-identity", "recoveryEid");
    return { kind: "by-eid" as const, emplId };
  });
  const activeStatus = task(activeStatusNode, [initial, identity, recovery, selectedRecord, crmResults], ({ input, outputs }) => ({
    input, identity: outputs["crm-identity"] ?? outputs["search-identity"], verifiedCrm: outputs["crm-selected-record"], recovered: outputs["crm-only-recovery"],
  }));
  return {
    recovery, activeStatus, steps: [[ACTIVE_STATUS_STEP, [recovery, activeStatus]]] as const,
    result: result(ActiveStatusOutcomeSchema, [initial, identity, matching, selectedRecord, crmResults, activeStatus], ({ input, outputs }) => outputs["active-status"] ?? derivePersonLookupOutcome({ input, identity: outputs["crm-identity"] ?? outputs["search-identity"], match: outputs["matching"], verifiedCrm: outputs["crm-selected-record"] }))
  };
}

export const personLookupActiveStatusDefinition = defineStep({
  group: ACTIVE_STATUS_STEP,
  build: buildActiveStatus,
  proof: {
    id: "person-lookup-active-status", order: 7,
    build: (parent: WorkflowDefinition<typeof PersonLookupInput>) => ({
      ...inheritStepProof(parent), code: "pla", label: ACTIVE_STATUS_STEP.label,
      summary: "Proves the Person Lookup active-status step with its prerequisite reads.",
      steps: (author: WorkflowAuthor<typeof PersonLookupInput>) => {
        const searching = buildSearching(author);
        const crossverify = buildCrossVerify(author, searching);
        const built = buildActiveStatus(author, searching, crossverify);
        return { steps: [...searching.steps, ...crossverify.steps, ...built.steps], result: built.result };
      },
    }),
  },
});
