import { z } from "zod";
import { ReadJobSummaryOutputSchema } from "../../../../models/systems/ucpath/read-job-summary.js";
import { MatchActiveEmploymentOutputSchema } from "../../../../models/workflows/separations/match-active-employment.js";
import { ReadSeparationPlanOutputSchema } from "../../../../models/workflows/separations/read-separation-plan.js";
import { SeparationsMatchSeparationSubject } from "../../../../models/workflows/separations/match-separation-subject.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { classifyJobStatus, kualiDepartmentOptionCode, kualiDepartmentOptionDescription } from "../../../../rules/separations/index.js";
import { classifyNameSimilarity } from "../../../../rules/matching/name-match.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { APPROVAL_NODE, COMPARISON_NODE, DEPARTMENT_NODE, EMPLOYMENT_NODE, GATE_NODE, JOB_SUMMARY_NODE, NAME_SEARCH_NODE, SUBJECT_NODE } from "./identity-check-keys.js";

const IdentityCheckFactsSchema = z.strictObject({
  emplId: EidSchema,
  emplRecord: z.string().min(1),
  department: z.string().min(1),
  payrollTitleCode: z.string().min(1),
  payrollTitle: z.string().min(1),
});

const SEPARATION_BUSINESS_UNIT = "SDCMP";

const typedDepartment = (facts: z.infer<typeof IdentityCheckFactsSchema>) => ({
  code: kualiDepartmentOptionCode(facts.department),
  description: kualiDepartmentOptionDescription(facts.department),
});

export const IDENTITY_CHECK_OMISSION: StepManualDeclaration = {
  form: {
    fields: [
      { key: "emplId", label: "Employee ID", kind: "eid" },
      { key: "emplRecord", label: "Empl record", kind: "text", help: "The active job's record number, e.g. 0." },
      { key: "department", label: "Department", kind: "text", help: "The Kuali option: code - name." },
      { key: "payrollTitleCode", label: "Title code", kind: "text" },
      { key: "payrollTitle", label: "Title", kind: "text" },
    ],
  },
  produces: {
    [SUBJECT_NODE]: ({ facts }) => {
      const typed = IdentityCheckFactsSchema.parse(facts);
      return { emplId: typed.emplId, emplIdSource: "operator-entered", searchedEmployeeId: typed.emplId, candidateCount: 1 };
    },
    [EMPLOYMENT_NODE]: ({ facts, scope }) => {
      const typed = IdentityCheckFactsSchema.parse(facts);
      const department = typedDepartment(typed);
      const summary = ReadJobSummaryOutputSchema.parse(scope.outputs[JOB_SUMMARY_NODE]);
      const rows = summary.jobRows.filter(row => row.emplRecord === typed.emplRecord);
      const selected = summary.emplId === typed.emplId && rows.length === 1 ? rows[0] : undefined;
      const position = selected?.positionNumber;
      return {
        ...(position?.state === "present" ? { positionNumber: position.value } : {}),
        rowIndex: selected?.rowIndex ?? 0, emplRecord: typed.emplRecord, businessUnit: SEPARATION_BUSINESS_UNIT,
        hrStatus: selected?.hrStatus.state === "present" ? selected.hrStatus.value : "Not shown",
        deptId: { state: "present", value: department.code }, department: { state: "present", value: department.description },
        payrollTitleCode: typed.payrollTitleCode, payrollTitle: typed.payrollTitle,
        effectiveDate: selected?.effectiveDate ?? { state: "absent", reason: "No unique record" }, rowCount: summary.rowCount,
      };
    },
    [DEPARTMENT_NODE]: ({ facts }) => {
      const typed = IdentityCheckFactsSchema.parse(facts);
      const department = typedDepartment(typed);
      return {
        option: typed.department, departmentCode: department.code, optionDescription: department.description,
        ucpathDepartment: department.description, observedOptionCount: 1,
      };
    },
  },
  skips: [NAME_SEARCH_NODE],
  refine: (facts) => {
    const option = typeof facts["department"] === "string" ? facts["department"] : "";
    return kualiDepartmentOptionCode(option) === "" || kualiDepartmentOptionDescription(option) === "" ? [{ field: "department", message: "Enter code - name." }] : [];
  },
};

const IdentityReviewFactsSchema = z.strictObject({ emplId: EidSchema, ucpathName: z.string().min(1) });

export const IDENTITY_REVIEW_OMISSION: StepManualDeclaration = {
  form: {
    fields: [
      { key: "emplId", label: "Employee ID", kind: "eid" },
      { key: "ucpathName", label: "Name in UCPath", kind: "text", help: "Last, First, as UCPath shows it." },
    ],
  },
  produces: {
    [APPROVAL_NODE]: ({ facts, scope }) => {
      const typed = IdentityReviewFactsSchema.parse(facts);
      const plan = ReadSeparationPlanOutputSchema.parse(scope.outputs["plan"]);
      const employment = MatchActiveEmploymentOutputSchema.parse(scope.outputs[EMPLOYMENT_NODE]);
      const { emplId } = SeparationsMatchSeparationSubject.output.parse(scope.outputs[SUBJECT_NODE]);
      if (typed.emplId !== emplId) throw new Error("the typed Employee ID is not the run's Employee ID; nothing was written");
      const tier = classifyJobStatus(employment.hrStatus === "Not shown"
        ? { state: "absent", reason: employment.hrStatus } : { state: "present", value: employment.hrStatus });
      const cell = (value: typeof employment.department) => value.state === "present" ? value.value : `(unreadable: ${value.reason})`;
      return {
        documentNumber: plan.documentNumber,
        approved: {
          authority: "operator-approval", emplId: typed.emplId, chosenFrom: "manual",
          evidenceDigest: sha256Hex(canonicalJsonStringify(typed)), ucpathName: typed.ucpathName,
          nameTier: classifyNameSimilarity(plan.employeeName, typed.ucpathName), approvalShape: "type-the-eid",
        },
        jobs: {
          disposition: tier === "active" ? "single-active-job" : tier === "inactive" ? "no-active-job" : "indeterminate-status",
          rowCount: 1, activeRowCount: Number(tier === "active"), inactiveRowCount: Number(tier === "inactive"),
          unknownRowCount: Number(tier === "unknown" || tier === "not-shown"),
          rows: [{
            rowIndex: employment.rowIndex, emplRecord: employment.emplRecord, hrStatus: employment.hrStatus, tier,
            department: cell(employment.department), jobTitle: employment.payrollTitle, effectiveDate: cell(employment.effectiveDate),
          }],
          unreadableCells: [],
        },
      };
    },
  },
  skips: [COMPARISON_NODE, GATE_NODE],
  skipsGatesAndTransactions: true,
};
