import { SeparationsProtectedInputBindingsSchema } from "../../../../models/write-safety/protected-input.js";
import { parseKualiFormDate } from "../../../../models/ui/kuali-separation-document.js";
import { LocalDateSchema } from "../../../../rules/identity/ids.js";
import type { WorkflowAuthor, WorkflowEntryScope } from "../../../../workflow-kit/workflow-definition.js";
import { requireFact } from "../../../../workflow-kit/workflow.js";
import type { SeparationsInput } from "../../workflow.js";
import type { buildTimecard } from "../kronos-timecard/step.js";
import type { buildExtraction } from "../kuali-extraction/step.js";
import { IDENTITY_CHECK_DISPLAY, IDENTITY_REVIEW_DISPLAY } from "./identity-check-display.js";
import {
  COMPARISON_NODE,
  DEPARTMENT_NODE,
  EMPLOYMENT_NODE,
  GATE_NODE,
  IDENTITY_CHECK_STEP,
  IDENTITY_REVIEW_STEP,
  JOB_SUMMARY_NODE,
  NAME_SEARCH_NODE,
  SUBJECT_NODE,
} from "./identity-check-keys.js";
import {
  approvalNode,
  comparisonNode,
  departmentOptionNode,
  documentEmployeeIdSearchNode,
  employmentNode,
  identityApprovalGate,
  jobSummaryNode,
  subjectNode,
} from "./identity-check-nodes.js";
import { IDENTITY_CHECK_OMISSION, IDENTITY_REVIEW_OMISSION } from "./identity-check-omission.js";

type Author = WorkflowAuthor<typeof SeparationsInput>;
type Extraction = ReturnType<typeof buildExtraction>;
type Subject = ReturnType<typeof resolveSubject>;
type Jobs = ReturnType<typeof readJobs>;
type Timecard = ReturnType<typeof buildTimecard>;
type ComparisonScope = WorkflowEntryScope<typeof SeparationsInput, ReturnType<typeof comparisonDependencies>>;
type ComparisonOutputs = ComparisonScope["outputs"];
type IdentityBuildInputs = Readonly<{ extraction: Extraction; resolved: Subject; jobs: Jobs; timecard: Timecard }>;

export function resolveSubject({ task }: Author, extraction: Extraction) {
  const { document } = extraction;
  const eidSearch = task(documentEmployeeIdSearchNode, [document], ({ outputs }) => {
    const eid = outputs["document"].employee.eid;
    if (eid.state !== "present") throw new Error("Person Org search is missing the document Employee ID");
    return { kind: "by-eid" as const, emplId: eid.value };
  });
  const subject = task(subjectNode, [document, eidSearch], ({ input, outputs }) => ({
    documentNumber: input.documentNumber,
    ...(input.operatorEmployeeId === undefined ? {} : { operatorEmployeeId: input.operatorEmployeeId }),
    documentEid: outputs["document"].employee.eid,
    searchSelection: outputs[NAME_SEARCH_NODE]?.selection,
  }));
  return { eidSearch, subject };
}

export function readJobs({ task, group }: Author, extraction: Extraction, resolved: Subject) {
  const { document } = extraction, { eidSearch, subject } = resolved;
  const jobSummary = task(jobSummaryNode, [extraction.plan, subject], ({ outputs }) => {
    const separationDate = parseKualiFormDate(outputs["plan"].kualiSeparationDate);
    return {
      emplId: outputs[SUBJECT_NODE].emplId,
      asOf: LocalDateSchema.parse(separationDate),
    };
  });
  const employment = task(employmentNode, [document, jobSummary], ({ input, outputs }) => ({
    documentNumber: input.documentNumber,
    jobSummary: outputs[JOB_SUMMARY_NODE],
    request: {
      studentTitleCode: outputs["document"].employee.studentTitleCode,
      additionalComments: outputs["document"].separation.additionalComments,
    },
  }));
  const departmentOption = task(
    departmentOptionNode,
    [document, employment],
    ({ input, outputs }) => ({
      deptId: outputs[EMPLOYMENT_NODE].deptId,
      department: outputs[EMPLOYMENT_NODE].department,
      observedOptions: outputs["document"].options.department,
      documentNumber: input.documentNumber,
    }),
  );
  return {
    jobSummary, employment, departmentOption,
    steps: [[group(IDENTITY_CHECK_STEP, { ...IDENTITY_CHECK_DISPLAY, manual: IDENTITY_CHECK_OMISSION }), [eidSearch, subject, jobSummary, employment, departmentOption]]] as const,
  };
}

function comparisonDependencies(extraction: Extraction, resolved: Subject, jobs: Jobs, timecard: Timecard) {
  const { document, plan, terminationType } = extraction;
  return [
    document, plan, resolved.subject, jobs.jobSummary, resolved.eidSearch, terminationType, jobs.departmentOption, jobs.employment, timecard.dates,
  ] as const;
}

function plannedTermination(outputs: ComparisonOutputs) {
  return {
    terminationType: outputs["termination-type"].terminationType,
    classification: outputs["termination-type"].classification,
    template: outputs["termination-type"].template,
    reasonCode: outputs["termination-type"].reasonCode,
    emplRecord: outputs[EMPLOYMENT_NODE].emplRecord,
    effectiveDate: outputs["dates"].terminationEffectiveDate,
    lastDateWorked: outputs["dates"].lastDayWorked,
    initiatorComments: outputs["dates"].terminationComments,
  };
}

function plannedDates(dates: ComparisonOutputs["dates"]) {
  return {
    kualiLastDayWorked: dates.kualiLastDayWorked,
    lastDayWorked: dates.lastDayWorked,
    lastDayWorkedChanged: dates.lastDayWorkedChanged,
    kualiSeparationDate: dates.kualiSeparationDate,
    separationDate: dates.separationDate,
    separationDateChanged: dates.separationDateChanged,
    separationDeterminingLeave: dates.separationDeterminingLeave,
    unclassifiedPayCodes: dates.unclassifiedPayCodes,
    source: dates.source,
  };
}

function plannedDocument(scope: ComparisonScope, timekeeperName: NonNullable<ComparisonScope["protectedInputBindings"]>[number]) {
  const { input, outputs } = scope;
  return {
    documentNumber: input.documentNumber,
    department: outputs[DEPARTMENT_NODE].option,
    departmentCode: outputs[DEPARTMENT_NODE].departmentCode,
    ucpathDepartment: outputs[DEPARTMENT_NODE].ucpathDepartment,
    payrollTitleCode: outputs[EMPLOYMENT_NODE].payrollTitleCode,
    payrollTitle: outputs[EMPLOYMENT_NODE].payrollTitle,
    terminationEffectiveDate: outputs["dates"].terminationEffectiveDate,
    timekeeperName,
  };
}

function comparisonBinding(scope: ComparisonScope) {
  const { input, outputs, protectedInputBindings } = scope;
  const timekeeperBinding = protectedInputBindings?.find(({ name }) => name === "timekeeperName");
  if (timekeeperBinding === undefined) throw new Error("protected input timekeeperName binding is absent");
  return {
    protectedBindings: SeparationsProtectedInputBindingsSchema.parse(protectedInputBindings),
    documentNumber: input.documentNumber,
    documentName: outputs["plan"].employeeName,
    documentEid: outputs["document"].employee.eid,
    emplId: outputs[SUBJECT_NODE].emplId,
    emplIdSource: outputs[SUBJECT_NODE].emplIdSource,
    jobSummary: outputs[JOB_SUMMARY_NODE],
    nameSelection: requireFact(outputs[NAME_SEARCH_NODE]?.selection, NAME_SEARCH_NODE, "selection"),
    searchedEmployeeId: outputs[SUBJECT_NODE].searchedEmployeeId,
    plan: {
      state: "planned" as const,
      termination: plannedTermination(outputs),
      document: plannedDocument(scope, timekeeperBinding),
      dates: plannedDates(outputs["dates"]),
    },
  };
}

export function buildIdentity({ task, gate, group }: Author, { extraction, resolved, jobs, timecard }: IdentityBuildInputs) {
  const { plan } = extraction, { subject } = resolved, { employment } = jobs;
  const comparison = task(comparisonNode, comparisonDependencies(extraction, resolved, jobs, timecard), comparisonBinding);
  const identityGate = gate(identityApprovalGate, [comparison]);
  const approval = task(approvalNode, [comparison, identityGate, plan, employment, subject], ({ outputs }) => ({
    packet: outputs[COMPARISON_NODE].packet,
    evidenceDigest: outputs[COMPARISON_NODE].evidenceDigest,
    approval: outputs[GATE_NODE],
  }));
  return {
    approval, steps: [[group(IDENTITY_REVIEW_STEP, { ...IDENTITY_REVIEW_DISPLAY, manual: IDENTITY_REVIEW_OMISSION }), [comparison, identityGate, approval]]] as const
  };
}
