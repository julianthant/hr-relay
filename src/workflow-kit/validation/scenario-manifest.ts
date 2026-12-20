import { z } from "zod";
import { ScenarioIdSchema } from "../../rules/identity/ids.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { defineWorkflowRole } from "./module-role.js";
import { workflowStructuralScenarioPath } from "./source-layout.js";

export const GRAPH_SCENARIO_FILE_PATTERN =
  /^tests\/scenario\/(?:[a-z0-9-]+\.scenario\.test\.ts|workflows\/(?:[a-z0-9-]+\/structural|[a-z0-9-]+\/steps\/[a-z0-9-]+\/structural)\.scenario\.test\.ts)$/u;
export const INTEGRATION_WALK_FILE_PATTERN = /^tests\/scenario\/[a-z0-9-]+\.walk\.test\.ts$/u;

export const DASHBOARD_SCENARIO_FILE_PATTERN =
  /^tests\/scenario\/dashboard\/[a-z0-9-]+\/[a-z0-9-]+\.scenario\.test\.ts$/u;

const STANDALONE_OCR_SCENARIO_FILE = "tests/workflows/standalone-ocr/workflow.integration.test.ts";

export const INTEGRATION_SCENARIO_FILES = [
  STANDALONE_OCR_SCENARIO_FILE,
  "tests/backend/processing/providers/ocr-approved-snapshot-adapter.integration.test.ts",
  "tests/workflows/emergency-contact-member/workflow.integration.test.ts",
  "tests/workflows/emergency-contact-member/workflow.save.integration.test.ts",
  "tests/workflows/i9-check-start/workflow.integration.test.ts",
  "tests/backend/processing/providers/ocr-review-adapter.integration.test.ts",
  "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts",
  "tests/workflows/person-lookup/workflow.reference-check.integration.test.ts",
  "tests/workflows/ucpath-check/workflow.test.ts",
  "tests/workflows/work-study/workflow.reference-check.integration.test.ts",
  "tests/workflows/separations/workflow.reference-check.integration.test.ts",
  "tests/workflows/onboarding/workflow.reference-check.integration.test.ts",
  "tests/workflows/i9-check-start/workflow.reference-check.integration.test.ts",
  "tests/workflows/emergency-contact/workflow.reference-check.integration.test.ts",
  "tests/workflows/i9-check/workflow.integration.test.ts",
  "tests/workflows/onboarding/workflow.integration.test.ts",
  "tests/backend/workbooks/workflow-workbook-service.integration.test.ts",
  "tests/backend/workbooks/workflow-workbook-service.reference.integration.test.ts",
  "tests/workflows/crm-doc-download/workflow.integration.test.ts",
  "tests/workflows/work-study/workflow.integration.test.ts",
  "tests/backend/systems/onbase/tasks/read-source-page.test.ts",
  "tests/backend/systems/onbase/driver/interpreter.test.ts",
  "tests/workflows/onbase/workflow.integration.test.ts",
] as const;
export const ExecutableScenarioSpecSchema = z.strictObject({
  scenarioId: ScenarioIdSchema,
  file: z.union([z.string().regex(GRAPH_SCENARIO_FILE_PATTERN), z.enum(INTEGRATION_SCENARIO_FILES)]),
});

const SEPARATIONS_KRONOS_TIMECARD_FILE = workflowStructuralScenarioPath("separations-kronos-timecard",
  defineWorkflowRole({ kind: "chunk-harness", of: "separations", step: "kronos-timecard" }));
const SEPARATIONS_KUALI_READ_FILE = workflowStructuralScenarioPath("separations-kuali-read",
  defineWorkflowRole({ kind: "chunk-harness", of: "separations", step: "kuali-extraction" }));
const SEPARATIONS_IDENTITY_CHECK_FILE = workflowStructuralScenarioPath("separations-identity-check",
  defineWorkflowRole({ kind: "chunk-harness", of: "separations", step: "identity-check" }));

const SEPARATIONS_UCPATH_TERMINATION_FILE = workflowStructuralScenarioPath("separations-ucpath-termination",
  defineWorkflowRole({ kind: "chunk-harness", of: "separations", step: "ucpath-transaction" }));
const SEPARATIONS_KUALI_FINALIZATION_FILE = workflowStructuralScenarioPath("separations-kuali-finalization",
  defineWorkflowRole({ kind: "chunk-harness", of: "separations", step: "kuali-finalization" }));
const SEPARATIONS_FILE = workflowStructuralScenarioPath("separations", defineWorkflowRole({ kind: "composition" }));

const PERSON_LOOKUP_FILE = workflowStructuralScenarioPath("person-lookup", defineWorkflowRole({ kind: "composition" }));
const I9_LOOKUP_FILE = workflowStructuralScenarioPath("i9-lookup", defineWorkflowRole({ kind: "standalone" }));

export const DECLARED_SCENARIO_MANIFEST = deepFreeze(ExecutableScenarioSpecSchema.array().parse([
  { scenarioId: "ocr/approved-snapshot", file: "tests/backend/processing/providers/ocr-approved-snapshot-adapter.integration.test.ts" },
  { scenarioId: "standalone-ocr/no-roster-review", file: STANDALONE_OCR_SCENARIO_FILE },
  { scenarioId: "standalone-ocr/saved-roster-match", file: STANDALONE_OCR_SCENARIO_FILE },
  { scenarioId: "standalone-ocr/roster-admission", file: STANDALONE_OCR_SCENARIO_FILE },
  { scenarioId: "standalone-ocr/blank-document", file: STANDALONE_OCR_SCENARIO_FILE },
  { scenarioId: "standalone-ocr/page-recovery", file: STANDALONE_OCR_SCENARIO_FILE },
  { scenarioId: "standalone-ocr/cancel", file: STANDALONE_OCR_SCENARIO_FILE },
  { scenarioId: "emergency-contact/unambiguous-addition", file: "tests/workflows/emergency-contact-member/workflow.integration.test.ts" },
  { scenarioId: "emergency-contact/exact-existing-effect", file: "tests/workflows/emergency-contact-member/workflow.integration.test.ts" },
  { scenarioId: "emergency-contact/conflict-refused", file: "tests/workflows/emergency-contact-member/workflow.integration.test.ts" },
  { scenarioId: "emergency-contact/dry-run", file: "tests/workflows/emergency-contact-member/workflow.integration.test.ts" },
  { scenarioId: "emergency-contact/unknown", file: "tests/workflows/emergency-contact-member/workflow.integration.test.ts" },
  { scenarioId: "emergency-contact/verified-save", file: "tests/workflows/emergency-contact-member/workflow.save.integration.test.ts" },
  { scenarioId: "i9-check-start/pdfs", file: "tests/workflows/i9-check-start/workflow.integration.test.ts" },
  { scenarioId: "workbooks/verify-person", file: "tests/workflows/person-lookup/workflow.reference-check.integration.test.ts" },
  { scenarioId: "work-study/reference-check", file: "tests/workflows/work-study/workflow.reference-check.integration.test.ts" },
  { scenarioId: "separations/reference-check", file: "tests/workflows/separations/workflow.reference-check.integration.test.ts" },
  { scenarioId: "separations-reference-check/reference-check", file: "tests/workflows/separations/workflow.reference-check.integration.test.ts" },
  { scenarioId: "onboarding/reference-check", file: "tests/workflows/onboarding/workflow.reference-check.integration.test.ts" },
  { scenarioId: "i9-check/reference-check", file: "tests/workflows/i9-check-start/workflow.reference-check.integration.test.ts" },
  { scenarioId: "emergency-contact-member/reference-check", file: "tests/workflows/emergency-contact/workflow.reference-check.integration.test.ts" },
  { scenarioId: "ocr/approved-records", file: "tests/backend/processing/providers/ocr-review-adapter.integration.test.ts" },
  { scenarioId: "onboarding/crm-extraction", file: "tests/workflows/onboarding/workflow.integration.test.ts" },
  { scenarioId: "onboarding/write-transactions", file: "tests/workflows/onboarding/workflow.integration.test.ts" },
  { scenarioId: "workbooks/publish", file: "tests/backend/workbooks/workflow-workbook-service.integration.test.ts" },
  { scenarioId: "workbooks/read-reference", file: "tests/backend/workbooks/workflow-workbook-service.reference.integration.test.ts" },
  { scenarioId: "crm-doc-download/worksheet-archives", file: "tests/workflows/crm-doc-download/workflow.integration.test.ts" },
  { scenarioId: "work-study/planned-transaction", file: "tests/workflows/work-study/workflow.integration.test.ts" },
  { scenarioId: "work-study/verified-save", file: "tests/workflows/work-study/workflow.integration.test.ts" },
  { scenarioId: "work-study/already-filed", file: "tests/workflows/work-study/workflow.integration.test.ts" },
  { scenarioId: "work-study/unknown", file: "tests/workflows/work-study/workflow.integration.test.ts" },
  { scenarioId: "i9-check/person", file: "tests/workflows/i9-check/workflow.integration.test.ts" },
  { scenarioId: "onbase/one-page", file: "tests/backend/systems/onbase/tasks/read-source-page.test.ts" },
  { scenarioId: "onbase/invalid-pdf", file: "tests/backend/systems/onbase/tasks/read-source-page.test.ts" },
  { scenarioId: "onbase/prepare", file: "tests/backend/systems/onbase/driver/interpreter.test.ts" },
  { scenarioId: "onbase/keyset-miss", file: "tests/backend/systems/onbase/driver/interpreter.test.ts" },
  { scenarioId: "onbase/identity-mismatch", file: "tests/backend/systems/onbase/driver/interpreter.test.ts" },
  { scenarioId: "onbase/saved-effect", file: "tests/backend/systems/onbase/driver/interpreter.test.ts" },
  { scenarioId: "onbase/committed", file: "tests/workflows/onbase/workflow.integration.test.ts" },
  { scenarioId: "onbase/unknown", file: "tests/workflows/onbase/workflow.integration.test.ts" },
  { scenarioId: "onbase/dry-run", file: "tests/workflows/onbase/workflow.integration.test.ts" },
  { scenarioId: "i9-lookup/signed", file: I9_LOOKUP_FILE },
  { scenarioId: "i9-lookup/unsigned", file: I9_LOOKUP_FILE },
  { scenarioId: "i9-lookup/historical", file: I9_LOOKUP_FILE },
  { scenarioId: "i9-lookup/not-found", file: I9_LOOKUP_FILE },
  { scenarioId: "i9-lookup/restricted", file: I9_LOOKUP_FILE },
  { scenarioId: "i9-lookup/ambiguous", file: I9_LOOKUP_FILE },
  { scenarioId: "i9-lookup/read-failed", file: I9_LOOKUP_FILE },
  { scenarioId: "ucpath-check/job-row", file: "tests/workflows/ucpath-check/workflow.test.ts" },
  { scenarioId: "ucpath-check/transaction", file: "tests/workflows/ucpath-check/workflow.test.ts" },
  { scenarioId: "ucpath-check/emergency-contacts", file: "tests/workflows/ucpath-check/workflow.test.ts" },

  { scenarioId: "person-lookup/s1", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s2", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s3", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s4", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s5", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s6", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s7", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s8", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s9", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s10", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s11", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s12", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s13", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s14", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s15", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/s16", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/m1b", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/m1", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/m2", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/m3", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/m4", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/m5", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/f1", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/f2", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/f3", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/f4", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/f5", file: "tests/workflows/person-lookup/workflow.scenarios.integration.test.ts" },
  { scenarioId: "person-lookup/happy-by-eid", file: PERSON_LOOKUP_FILE },
  { scenarioId: "person-lookup/happy-by-eid-with-dates", file: PERSON_LOOKUP_FILE },
  { scenarioId: "person-lookup/ambiguous-name", file: PERSON_LOOKUP_FILE },
  { scenarioId: "person-lookup/not-found", file: PERSON_LOOKUP_FILE },
  { scenarioId: "person-lookup/crm-failure-retry", file: PERSON_LOOKUP_FILE },
  { scenarioId: "person-lookup/crm-subject-mismatch", file: PERSON_LOOKUP_FILE },
  { scenarioId: "person-lookup/ucpath-drill-subject-mismatch", file: PERSON_LOOKUP_FILE },

  { scenarioId: "person-lookup/resume-from-checkpoints", file: PERSON_LOOKUP_FILE },
  { scenarioId: "person-lookup/restart-from-start", file: PERSON_LOOKUP_FILE },
  { scenarioId: "ocr/extract/complete", file: "tests/scenario/ocr-extraction.scenario.test.ts" },
  {
    scenarioId: "ocr/extract/illegible-mandatory",
    file: "tests/scenario/ocr-extraction.scenario.test.ts",
  },
  {
    scenarioId: "ocr/extract/skipped-field-refused",
    file: "tests/scenario/ocr-extraction.scenario.test.ts",
  },
  {
    scenarioId: "ocr/extract/provider-unavailable",
    file: "tests/scenario/ocr-extraction.scenario.test.ts",
  },
  { scenarioId: "intake/pdf/every-page", file: "tests/scenario/intake-pdf-pages.scenario.test.ts" },
  { scenarioId: "intake/pdf/page-window", file: "tests/scenario/intake-pdf-pages.scenario.test.ts" },
  {
    scenarioId: "intake/pdf/page-out-of-range",
    file: "tests/scenario/intake-pdf-pages.scenario.test.ts",
  },
  { scenarioId: "intake/pdf/unreadable", file: "tests/scenario/intake-pdf-pages.scenario.test.ts" },
  {
    scenarioId: "normalization/contact/rule-only",
    file: "tests/scenario/normalization-contact.scenario.test.ts",
  },
  {
    scenarioId: "normalization/contact/census-advice",
    file: "tests/scenario/normalization-contact.scenario.test.ts",
  },
  {
    scenarioId: "normalization/contact/nominatim-fallback",
    file: "tests/scenario/normalization-contact.scenario.test.ts",
  },
  {
    scenarioId: "normalization/contact/advisory-unavailable",
    file: "tests/scenario/normalization-contact.scenario.test.ts",
  },
  {
    scenarioId: "normalization/contact/ambiguous",
    file: "tests/scenario/normalization-contact.scenario.test.ts",
  },
  { scenarioId: "roster/match/exact-eid", file: "tests/scenario/roster-match.scenario.test.ts" },
  { scenarioId: "roster/match/name-only", file: "tests/scenario/roster-match.scenario.test.ts" },
  { scenarioId: "roster/match/ambiguous", file: "tests/scenario/roster-match.scenario.test.ts" },
  {
    scenarioId: "roster/match/name-eid-conflict",
    file: "tests/scenario/roster-match.scenario.test.ts",
  },
  { scenarioId: "roster/match/no-match", file: "tests/scenario/roster-match.scenario.test.ts" },
  { scenarioId: "intake/spreadsheet/happy", file: "tests/scenario/intake-extraction.scenario.test.ts" },
  { scenarioId: "intake/spreadsheet/no-header", file: "tests/scenario/intake-extraction.scenario.test.ts" },
  {
    scenarioId: "intake/spreadsheet/duplicate-headers",
    file: "tests/scenario/intake-extraction.scenario.test.ts",
  },
  { scenarioId: "intake/spreadsheet/unreadable", file: "tests/scenario/intake-extraction.scenario.test.ts" },
  {
    scenarioId: "separations-kronos-timecard/reads-a-real-timecard",
    file: SEPARATIONS_KRONOS_TIMECARD_FILE,
  },
  {
    scenarioId: "separations-kronos-timecard/timecard-without-punches",
    file: SEPARATIONS_KRONOS_TIMECARD_FILE,
  },
  {
    scenarioId: "separations-kronos-timecard/employee-not-found",
    file: SEPARATIONS_KRONOS_TIMECARD_FILE,
  },
  {
    scenarioId: "separations-kronos-timecard/search-no-signal",
    file: SEPARATIONS_KRONOS_TIMECARD_FILE,
  },
  {
    scenarioId: "separations-kronos-timecard/wrong-employee-timecard",
    file: SEPARATIONS_KRONOS_TIMECARD_FILE,
  },
  {
    scenarioId: "separations-kuali-read/reads-a-real-separation-document",
    file: SEPARATIONS_KUALI_READ_FILE,
  },
  {
    scenarioId: "separations-kuali-read/unprocessed-document-absent-arms",
    file: SEPARATIONS_KUALI_READ_FILE,
  },
  {
    scenarioId: "separations-kuali-read/non-separation-document",
    file: SEPARATIONS_KUALI_READ_FILE,
  },
  {
    scenarioId: "separations-kuali-read/unparseable-separation-date",
    file: SEPARATIONS_KUALI_READ_FILE,
  },
  {
    scenarioId: "separations-kuali-read/unknown-termination-type",
    file: SEPARATIONS_KUALI_READ_FILE,
  },
  { scenarioId: "separations-identity-check/single-active-job", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-identity-check/similar-name-never-auto-proceeds", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-identity-check/different-name-two-candidates", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-identity-check/already-terminated-single-row", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-identity-check/already-terminated-multi-row", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-identity-check/concurrent-active-jobs", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-identity-check/unreadable-department", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-identity-check/job-summary-not-found", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-identity-check/gate-approved", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-identity-check/gate-rejected", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-identity-check/gate-evidence-moved", file: SEPARATIONS_IDENTITY_CHECK_FILE },
  { scenarioId: "separations-ucpath-termination/dry-run-preview", file: SEPARATIONS_UCPATH_TERMINATION_FILE },
  { scenarioId: "separations-ucpath-termination/already-present", file: SEPARATIONS_UCPATH_TERMINATION_FILE },
  { scenarioId: "separations-ucpath-termination/subject-mismatch", file: SEPARATIONS_UCPATH_TERMINATION_FILE },
  { scenarioId: "separations-ucpath-termination/committed", file: SEPARATIONS_UCPATH_TERMINATION_FILE },
  { scenarioId: "separations-ucpath-termination/gate-approved", file: SEPARATIONS_UCPATH_TERMINATION_FILE },
  {
    scenarioId: "separations-ucpath-termination/pending-sweep-committed",
    file: SEPARATIONS_UCPATH_TERMINATION_FILE,
  },
  { scenarioId: "separations-ucpath-termination/emplid-not-recognized", file: SEPARATIONS_UCPATH_TERMINATION_FILE },
  { scenarioId: "separations-ucpath-termination/submit-refused", file: SEPARATIONS_UCPATH_TERMINATION_FILE },
  {
    scenarioId: "separations-ucpath-termination/last-date-worked-not-verified",
    file: SEPARATIONS_UCPATH_TERMINATION_FILE,
  },
  {
    scenarioId: "separations-ucpath-termination/submit-outcome-unknown",
    file: SEPARATIONS_UCPATH_TERMINATION_FILE,
  },
  {
    scenarioId: "separations-ucpath-termination/unreadable-probe-is-not-absent",
    file: SEPARATIONS_UCPATH_TERMINATION_FILE,
  },
  {
    scenarioId: "separations-ucpath-termination/pending-sweep-nothing-to-do",
    file: SEPARATIONS_UCPATH_TERMINATION_FILE,
  },
  {
    scenarioId: "separations-ucpath-termination/pending-sweep-refuses-unreadable-scan",
    file: SEPARATIONS_UCPATH_TERMINATION_FILE,
  },
  {
    scenarioId: "separations-kuali-finalization/stage-refusals",
    file: SEPARATIONS_KUALI_FINALIZATION_FILE,
  },
  {
    scenarioId: "separations-kuali-finalization/save-verify-read-back",
    file: SEPARATIONS_KUALI_FINALIZATION_FILE,
  },
  {
    scenarioId: "separations-kuali-finalization/department-option-refusals",
    file: SEPARATIONS_KUALI_FINALIZATION_FILE,
  },
  { scenarioId: "separations-kuali-finalization/dry-run-preview", file: SEPARATIONS_KUALI_FINALIZATION_FILE },
  { scenarioId: "separations-kuali-finalization/subject-mismatch", file: SEPARATIONS_KUALI_FINALIZATION_FILE },
  { scenarioId: "separations-kuali-finalization/committed", file: SEPARATIONS_KUALI_FINALIZATION_FILE },
  { scenarioId: "separations-kuali-finalization/already-present", file: SEPARATIONS_KUALI_FINALIZATION_FILE },
  {
    scenarioId: "separations-kuali-finalization/save-not-landed-parks",
    file: SEPARATIONS_KUALI_FINALIZATION_FILE,
  },
  { scenarioId: "separations-kuali-finalization/gate-approved", file: SEPARATIONS_KUALI_FINALIZATION_FILE },
  { scenarioId: "separations/action-resolved", file: SEPARATIONS_FILE },
  { scenarioId: "separations/action-not-in-action-list", file: SEPARATIONS_FILE },
  { scenarioId: "separations/action-ambiguous", file: SEPARATIONS_FILE },
  { scenarioId: "separations/plan-refusals", file: SEPARATIONS_FILE },
  { scenarioId: "separations/subject-resolution", file: SEPARATIONS_FILE },
  { scenarioId: "separations/employment-refusals", file: SEPARATIONS_FILE },
  { scenarioId: "separations/date-reconciliation", file: SEPARATIONS_FILE },
  { scenarioId: "separations/receipt-refusals", file: SEPARATIONS_FILE },
  { scenarioId: "separations/kronos-hard-fails", file: SEPARATIONS_FILE },
  { scenarioId: "separations/gate-approved", file: SEPARATIONS_FILE },
  { scenarioId: "separations/dry-run-preview", file: SEPARATIONS_FILE },
  { scenarioId: "separations/subject-mismatch", file: SEPARATIONS_FILE },
  { scenarioId: "separations/pending-sweep-committed", file: SEPARATIONS_FILE },
  { scenarioId: "separations/pending-sweep-nothing-to-do", file: SEPARATIONS_FILE },
  { scenarioId: "separations/termination-committed", file: SEPARATIONS_FILE },
  { scenarioId: "separations/termination-already-present", file: SEPARATIONS_FILE },
  { scenarioId: "separations/finalization-committed", file: SEPARATIONS_FILE },
  { scenarioId: "separations/finalization-already-present", file: SEPARATIONS_FILE },
  { scenarioId: "separations/finalization-parks-after-termination", file: SEPARATIONS_FILE },
  { scenarioId: "separations/re-read-is-a-new-item", file: SEPARATIONS_FILE },
  { scenarioId: "separations/gate-resume-shape", file: SEPARATIONS_FILE },
]));
