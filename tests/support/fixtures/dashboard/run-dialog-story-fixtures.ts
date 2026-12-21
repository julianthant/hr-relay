import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { START_DOOR_ABSENCE } from "../../../../src/dashboard/surfaces/run-start/run-start-model.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { FrontendBootstrapWireSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { z } from "zod";
import { CRM_DOCUMENT_ROSTER_FIELDS } from "../../../../src/models/workflows/crm-doc-download/documents.js";
import { ONBOARDING_ROSTER_TYPE_ID } from "../../../../src/models/workflows/onboarding/roster.js";
import { RerunValuesRequestSchema, RerunValuesResponseSchema, type RerunValuesResponse } from "../../../../src/models/dashboard/rerun-values.js";
import { RerunWarningWireSchema, type RerunWarningWire } from "../../../../src/models/dashboard/rerun-warning.js";
import { OcrSourceUploadSchema } from "../../../../src/models/ocr/review.js";
import { StartPlanWireSchema, type StartPlanWire } from "../../../../src/models/dashboard/start-plan.js";
import { PreflightReadinessWireSchema, type PreflightCheckId, type PreflightReadinessWire } from "../../../../src/models/preflight/preflight-contract.js";
import { expectedPreflightChecks, mandatoryCapabilitiesForPreflightCheck, RuntimeCapabilitySchema } from "../../../../src/rules/preflight/preflight-semantics.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { CommandResultSchema, type CommandResult } from "../../../../src/rules/commands/commands.js";
import intakeSnapshot from "./run-dialog-intake-sessions.json" with { type: "json" };
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from "./fixture-chatgpt-account.js";
import bootstrapSnapshot from "./run-dialog-bootstrap.json" with { type: "json" };
import workStudySnapshot from "./run-dialog-work-study.json" with { type: "json" };
import separationsSnapshot from "./run-dialog-separations.json" with { type: "json" };
import onboardingSnapshot from "./run-dialog-onboarding.json" with { type: "json" };

export const RUN_DIALOG_BOOTSTRAP = FrontendBootstrapWireSchema.parse(bootstrapSnapshot);
const FIXTURE_BOOTSTRAP = RUN_DIALOG_BOOTSTRAP;
const RUN_ID = "10000000-0000-4000-8000-000000000001";

export const RUN_DIALOG_ACTOR = "local-operator";
export const RUN_DIALOG_WORKFLOW = "person-lookup";
export const RUN_DIALOG_TYPED = "10873698";
const HASH = "a".repeat(64);

const startWorkflows = (workflows: readonly unknown[]): readonly RunStartWorkflow[] => parseWorkflows(workflows).map((entry): RunStartWorkflow => {
  const start = entry.start;
  return {
    workflowId: String(entry.id), label: entry.label, categoryId: entry.categoryId, role: entry.role, icon: entry.icon,
    ...(entry.code === undefined ? {} : { code: entry.code }),
    ...(start.summary === undefined ? {} : { summary: start.summary }),
    launchModes: { state: "live", supportsDryRun: start.inputRun?.supportsDryRun === true || start.uploadRun?.supportsDryRun === true },
    enqueue: start.enqueue, version: start.version, steps: start.steps,
    ...(start.rows === undefined ? {} : { rows: start.rows }),
    inputRun: start.inputRun === undefined ? { state: "absent", reason: START_DOOR_ABSENCE["no-typed-input"] } : { state: "present", surface: start.inputRun },
    spreadsheetIntake: start.spreadsheetIntake, requiredWorkbookFields: start.requiredWorkbookFields, workbookReference: start.workbookReference,
  };
});
export const RUN_DIALOG_WORKFLOWS = startWorkflows(FIXTURE_BOOTSTRAP.workflows);

export const RUN_DIALOG_CATALOG = buildWorkflowCatalog(RUN_DIALOG_WORKFLOWS,
  Object.freeze(Object.fromEntries(RUN_DIALOG_WORKFLOWS.map(flow => [flow.workflowId, "served" as const]))));

export const RUN_DIALOG_ONBOARDING_CATALOG = buildWorkflowCatalog(startWorkflows([onboardingSnapshot]), { onboarding: "served" });

const catalogOf = (patch: (flow: RunStartWorkflow) => RunStartWorkflow) => { const flows = RUN_DIALOG_WORKFLOWS.map(patch);
  return buildWorkflowCatalog(flows, Object.freeze(Object.fromEntries(flows.map(flow => [flow.workflowId, "served" as const])))); };
const literal = (text: string) => ({ segments: [{ kind: "literal" as const, text }] });
const typedInput = (flow: RunStartWorkflow, supportsDryRun: boolean): RunStartWorkflow => flow.inputRun.state === "present"
  ? { ...flow, launchModes: { state: "live", supportsDryRun }, inputRun: { state: "present", surface: { ...flow.inputRun.surface, supportsDryRun } } } : flow;
export const RUN_DIALOG_DRY_RUN_CATALOG = catalogOf(flow => typedInput(flow, true));
export const RUN_DIALOG_REFERENCE_CATALOG = catalogOf(flow => ({ ...flow, requiredWorkbookFields: ["eid"], workbookReference: { id: "roster-type", keyFieldId: "eid", mode: "keys", writableFields: [] } }));
export const RUN_DIALOG_CRM = "crm-doc-download";
export const RUN_DIALOG_SEVERAL_SHEETS_CATALOG = catalogOf(flow => ({ ...flow, workflowId: RUN_DIALOG_CRM, label: "CRM Document Download", icon: "FileText", code: "cd",
  requiredWorkbookFields: [...CRM_DOCUMENT_ROSTER_FIELDS], workbookReference: { id: ONBOARDING_ROSTER_TYPE_ID, keyFieldId: "email", mode: "keys", writableFields: [] },
  inputRun: flow.inputRun.state === "present" ? { state: "present", surface: { ...flow.inputRun.surface, placeholder: "Enter employee IDs or emails for one batch" } } : flow.inputRun }));
export const RUN_DIALOG_SAVED_ROWS_CATALOG = catalogOf(flow => ({ ...flow, requiredWorkbookFields: ["eid"], workbookReference: { id: "roster-type", keyFieldId: "eid", mode: "keys", writableFields: [] },
  inputRun: flow.inputRun.state === "present" ? { state: "present", surface: { ...flow.inputRun.surface, workbookRows: { typeId: "roster-type", inputField: "eid" } } } : flow.inputRun }));
export const RUN_DIALOG_CHECK_CATALOG = catalogOf(flow => ({ ...flow, workbookCheck: { id: "reference-check", keyFieldId: "eid" } }));
const pdfFlow = (flow: RunStartWorkflow): RunStartWorkflow => ({ ...flow, launchModes: { state: "live", supportsDryRun: true }, inputRun: { state: "absent", reason: "PDF input" }, uploadRun: {
  pdfInput: { documentField: "document", fileNameField: "fileName", readingIdField: "readingId", fixed: {} }, title: literal("Upload PDFs"),
  fields: [{ kind: "boolean", field: "extractWithOcr", label: "Read with OCR", initial: true, description: "Turn off for text PDFs." },
    { kind: "select", field: "form", label: "Form", required: true, options: [{ value: "i9", label: "I-9" }, { value: "w4", label: "W-4" }] }],
  accepts: [{ mediaType: "application/pdf", extensions: [".pdf"], maxBytes: PositiveIntSchema.parse(25 * 1024 * 1024) }], successMessage: literal("Started."), supportsDryRun: true } });
export const RUN_DIALOG_PDF_CATALOG = catalogOf(pdfFlow);
export const RUN_DIALOG_PDF_REFERENCE_CATALOG = catalogOf(flow => ({ ...pdfFlow(flow), requiredWorkbookFields: ["eid"], workbookReference: { id: "roster-type", keyFieldId: "eid", mode: "keys", writableFields: [] } }));

export const runDialogUpload: DashboardClient["uploadOcrSource"] = async request => OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: "local-operator", uploadedAt: "2026-08-26T21:00:00.000Z",
  artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: request.bytes.length, sha256: Array.from(request.bytes.slice(0, 32), byte => byte.toString(16).padStart(2, "0")).join("").padEnd(64, "0") } });

export function runDialogPlan(startPlanId = "5a000000-0000-4000-8000-000000000001"): StartPlanWire {
  return StartPlanWireSchema.parse({
    wireVersion: 1, startPlanId, workflowId: RUN_DIALOG_WORKFLOW, expectedVersion: 4, expiresAt: "2026-08-26T21:47:03.000Z", dryRun: false, priority: "interactive",
    plannedBy: RUN_DIALOG_ACTOR, configSnapshotId: "c0000000-0000-4000-8000-000000000001",
    fingerprints: { descriptorFingerprint: HASH, configFingerprint: HASH, ingressSchemaHash: HASH, canonicalInputSchemaHash: HASH, inputFingerprint: HASH },
    planned: [{ logicalKey: "entry:1", title: "Ada Lovelace", subtitle: "E1234567", matchKey: "eid:E1234567" }], refused: [],
  });
}

export const RUN_DIALOG_APPLIED: CommandResult = CommandResultSchema.parse({ state: "applied", commandId: "3a000000-0000-4000-8000-000000000001",
  affectedTargets: [{ family: "start", workflowId: RUN_DIALOG_WORKFLOW, startPlanId: "5a000000-0000-4000-8000-000000000001", expectedVersion: 4 }] });
export const RUN_DIALOG_CONFLICT: CommandResult = CommandResultSchema.parse({ state: "conflict", commandId: "3a000000-0000-4000-8000-000000000002",
  currentVersion: 7, message: "The start plan was built against version 4." });

export type ServedCheck = Readonly<{ check: PreflightCheckId; status: "pass" | "warning" | "fail"; summary?: string }>;
const ALL_CAPABILITIES = RuntimeCapabilitySchema.options;
export function runDialogReadiness(checks: readonly ServedCheck[]): PreflightReadinessWire {
  const results = expectedPreflightChecks(ALL_CAPABILITIES).map(({ id }) => {
    const named = checks.find(({ check }) => check === id);
    const status = named?.status ?? "pass";
    const summary = named?.summary ?? `${id} is ${status === "pass" ? "ready" : "not ready"}`;
    return status === "pass" ? { status, check: id, summary }
      : status === "warning" ? { status, check: id, summary, impact: "A feature may be unavailable.", remediation: "Review it." }
      : { status, check: id, summary, blocks: mandatoryCapabilitiesForPreflightCheck(id, ALL_CAPABILITIES), remediation: "Fix it." };
  });
  return PreflightReadinessWireSchema.parse({ state: "present", report: { configFingerprint: HASH, descriptorFingerprint: HASH, checkedAt: "2026-08-26T21:00:00.000Z",
    requestedCapabilities: ALL_CAPABILITIES, results } });
}
export const RUN_DIALOG_READY = runDialogReadiness([]);

export function runDialogClient(served: Partial<DashboardClient> = {}): DashboardClient {
  const methods: Partial<DashboardClient> = { readPreflight: async () => RUN_DIALOG_READY, checkChatGptAccount: async () => FIXTURE_CHATGPT_OCR_AVAILABLE, ...served };
  return new Proxy(methods, { get(target, property): unknown {
    const impl: unknown = Reflect.get(target, property);
    if (impl === undefined && typeof property === "string" && property !== "then") throw new Error(`the Run dialog story reached for client.${property}, which it does not serve`);
    return impl;
  } }) as DashboardClient;
}

export const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

export const RUN_DIALOG_RERUN_SOURCE = { ...RerunValuesRequestSchema.parse({ runId: RUN_ID, expectedVersion: 3 }), label: "Ada Lovelace" };
const STEPS = ["searching", "cross-verify", "active-status"] as const;

export const RUN_DIALOG_RERUN_CATALOG = catalogOf(flow => ({ ...flow, steps: flow.steps.map(step => step.control.state === "required"
  ? { ...step, control: { state: "omittable" as const, form: { fields: [] }, forces: [] } } : step) }));

export function runDialogRerunSnapshot(outcome: "failed" | "done" = "failed"): RerunValuesResponse {
  return RerunValuesResponseSchema.parse({ state: "available", snapshot: {
    sourceInput: { state: "available", value: { emplId: RUN_DIALOG_TYPED } },
    source: { runId: RUN_ID, version: 3, workflow: RUN_DIALOG_WORKFLOW, descriptorVersion: RUN_DIALOG_WORKFLOWS[0]?.version ?? 1, contractFingerprint: HASH, outcome, dryRun: false, priority: "interactive", browserMode: "headless" },
    steps: STEPS.map((key, index) => { const ok = outcome === "done" || index < 2; return { key, state: ok ? "completed" : "failed",
      nodes: [{ nodeId: key, state: ok ? "completed" : "failed", reason: ok ? "checkpoint" : "failure" }] }; }),
    values: [{ state: "available", sourceStepKey: "searching", nodeId: "searching", fieldPath: "emplId", label: "Employee ID", targetFieldPath: "emplId", value: RUN_DIALOG_TYPED,
      checkpoint: { attempt: 1, writtenAt: "2026-08-26T20:00:00.000Z" },
      provenance: { path: "emplId", source: "live", observedAt: "2026-08-26T20:00:00.000Z", originalObservedAt: "2026-08-26T20:00:00.000Z" } }],
    transactions: [],
  } });
}

const [WORK_STUDY] = startWorkflows([workStudySnapshot]);
if (WORK_STUDY === undefined) throw new Error("the saved Work-Study entry is missing");
export const RUN_DIALOG_WORK_STUDY = WORK_STUDY.workflowId;
export const RUN_DIALOG_WRITE_RERUN_CATALOG = buildWorkflowCatalog([WORK_STUDY], Object.freeze({ [WORK_STUDY.workflowId]: "served" as const }));
const WRITE_NODES = { "ucpath-auth": ["paypath-position"], "reference-check": ["reference-fields-start", "reference-field-review-start", "reference-fields-paypath-position", "reference-field-review-paypath-position"], transaction: ["transaction-plan", "save-transaction"] } as const;
const WRITE_RECEIPT = { nodeId: "save-transaction", taskId: "ucpath/submit-paypath-work-study", writeIntentId: "20000000-0000-4000-8000-000000000002", evidenceDigest: HASH } as const;

export function runDialogWriteRerunSnapshot(): RerunValuesResponse {
  return RerunValuesResponseSchema.parse({ state: "available", snapshot: {
    sourceInput: { state: "available", value: { emplId: RUN_DIALOG_TYPED, effectiveDate: "2026-08-03" } },
    source: { runId: RUN_ID, version: 3, workflow: RUN_DIALOG_WORK_STUDY, descriptorVersion: WORK_STUDY.version, contractFingerprint: HASH, outcome: "cancelled", dryRun: false, priority: "interactive", browserMode: "headless" },
    steps: WORK_STUDY.steps.map(({ key }) => key !== "transaction"
      ? { key, state: "completed", nodes: (WRITE_NODES[key as keyof typeof WRITE_NODES] ?? []).map(nodeId => ({ nodeId, state: "completed", reason: nodeId.startsWith("reference-field-review-") ? "condition-skipped" : "checkpoint" })) }
      : { key, state: "unfinished", nodes: [{ nodeId: "transaction-plan", state: "completed", reason: "checkpoint" },
        { nodeId: "save-transaction", state: "unfinished", reason: "incomplete-execution" }] }),
    values: [], transactions: [{ stepKey: "transaction", ...WRITE_RECEIPT, disposition: "committed", filedBySource: true }],
  } });
}

export function runDialogWriteRerunWarning(): RerunWarningWire {
  return RerunWarningWireSchema.parse({ workflowId: RUN_DIALOG_WORK_STUDY, rerun: {
    source: { runId: RUN_ID, expectedVersion: 3, intent: "rerun", selectedStepKeys: WORK_STUDY.steps.map(({ key }) => key) },
    warnings: [{ ...WRITE_RECEIPT, system: "ucpath", businessKeyDigest: HASH }], warningDigest: HASH,
  } });
}

const [SEPARATIONS] = startWorkflows([separationsSnapshot]);
if (SEPARATIONS === undefined) throw new Error("the saved Separations entry is missing");
export const RUN_DIALOG_SEPARATIONS = SEPARATIONS.workflowId;
export const RUN_DIALOG_SEPARATIONS_CATALOG = buildWorkflowCatalog([SEPARATIONS], Object.freeze({ [SEPARATIONS.workflowId]: "served" as const }));
export const RUN_DIALOG_SEPARATIONS_TYPED = "4510";
const done = (nodeId: string) => ({ nodeId, state: "completed", reason: "checkpoint" });
const byHand = (nodeId: string) => ({ nodeId, state: "completed", reason: "step-omitted" });
const typed = (nodeId: string) => ({ nodeId, state: "completed", reason: "operator-asserted" });
const SEPARATIONS_SOURCE_STEPS = {
  "kuali-extraction": [done("resolve-action"), done("document"), done("plan"), done("termination-type")],
  "identity-check": [done("subject"), done("job-summary"), done("employment"), done("department-option")],
  "kronos-timecard": [byHand("timecard-search"), byHand("timecard"), typed("dates")],
  "identity-review": [done("comparison"), { nodeId: "identity-approval", state: "completed", reason: "gate-result" }, done("approval")],
  "reference-check": [{ nodeId: "reference-check", state: "completed", reason: "condition-skipped" }],
  "pending-termination": [byHand("pending-set"), byHand("clear-pending")],
  "ucpath-transaction": [byHand("file-termination"), typed("receipt")],
  "kuali-finalization": [{ nodeId: "filing-presence", state: "completed", reason: "settled-transaction" }, { nodeId: "finalize-kuali", state: "failed", reason: "failure" }],
} as const;

export function runDialogSeparationsRerunSnapshot(): RerunValuesResponse {
  return RerunValuesResponseSchema.parse({ state: "available", snapshot: {
    sourceInput: { state: "available", value: { documentNumber: RUN_DIALOG_SEPARATIONS_TYPED } },
    source: { runId: RUN_ID, version: 3, workflow: RUN_DIALOG_SEPARATIONS, descriptorVersion: SEPARATIONS.version, contractFingerprint: HASH, outcome: "failed", dryRun: false, priority: "interactive", browserMode: "headless" },
    steps: SEPARATIONS.steps.map(({ key }) => {
      const nodes = SEPARATIONS_SOURCE_STEPS[key as keyof typeof SEPARATIONS_SOURCE_STEPS];
      return { key, state: nodes.some(node => node.state === "failed") ? "failed" : "completed", nodes };
    }),
    values: [], transactions: [],
    typed: [{ step: "kronos-timecard", facts: { lastDayWorked: "06/18/2026", separationDate: "06/18/2026" } },
      { step: "pending-termination", facts: {} }, { step: "ucpath-transaction", facts: { transactionNumber: "T002204014", approvalStatus: "Approved", effectiveDate: "06/20/2026" } }],
  } });
}

export function runDialogRerunWarning(repeats = true): RerunWarningWire {
  return RerunWarningWireSchema.parse({ workflowId: RUN_DIALOG_WORKFLOW, rerun: {
    source: { runId: RUN_ID, expectedVersion: 3, intent: "rerun", selectedStepKeys: [...STEPS] },
    warnings: !repeats ? [] : [{ nodeId: "active-status", taskId: "ucpath/active-status", system: "ucpath", businessKeyDigest: HASH,
      writeIntentId: "20000000-0000-4000-8000-000000000001", evidenceDigest: HASH }],
    warningDigest: HASH,
  } });
}

const INTAKE_KEYS = ["mapping", "validated", "manifest", "rerun"] as const;
export const RUN_DIALOG_INTAKE = z.strictObject({
  ids: z.strictObject(Object.fromEntries(INTAKE_KEYS.map(key => [key, z.string()])) as Record<(typeof INTAKE_KEYS)[number], z.ZodString>),
  sessions: z.record(z.string(), IntakeSessionWireSchema),
}).parse(intakeSnapshot);
export const intakeSession = (key: (typeof INTAKE_KEYS)[number], change: Record<string, unknown> = {}): IntakeSessionWire =>
  IntakeSessionWireSchema.parse({ ...RUN_DIALOG_INTAKE.sessions[RUN_DIALOG_INTAKE.ids[key]], ...change });
