import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { TEST_TARGET_REGISTRY, TestTargetRegistrySchema } from "../../../src/backend/app/registries/test-target-registry.js";
import { BoundaryFailureSchema } from "../../../src/models/failures/boundary-failure.js";
import { ArtifactRefWireSchema, ArtifactResourceWireSchema, CapturePointerWireSchema } from "../../../src/models/dashboard/artifacts.js";
import { FrontendBootstrapWireSchema } from "../../../src/models/dashboard/bootstrap.js";
import { DiagnosticBundleWireSchema } from "../../../src/models/dashboard/diagnostic-bundle.js";
import { DashboardDayWireSchema } from "../../../src/models/dashboard/projection.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { DashboardStreamEnvelopeSchema } from "../../../src/models/dashboard/subscription.js";
import { ProviderAdapterOutcomeSchema, ProviderRequestEnvelopeSchema, ProviderResponseEnvelopeSchema } from "../../../src/models/providers/providers.js";
import { buildPreflightReport, PreflightObservationSchema, PreflightReportSchema, PreflightResultSchema, requiredPreflightChecks } from "../../../src/models/preflight/preflight.js";
import { ClassifiedDiagnosticValueSchema, RedactionResultSchema } from "../../../src/rules/redaction/redaction.js";
import { RUNTIME_DEPENDENCY_REGISTRY, RuntimeDependencyRegistrySchema } from "../../../src/models/runtime/runtime-dependencies.js";
import { RUNTIME_ENVIRONMENT_REGISTRY, RuntimeEnvironmentRegistrySchema } from "../../../src/models/runtime/runtime-environment.js";
import { SchemaBoundCanonicalValueSchema } from "../../../src/models/validation/schema-bound-value.js";
import { DataPointSchema, RecordedDataPointSchema, TaskProvenanceResultSchema, TaskUpstreamCheckpointEvidenceSchema } from "../../../src/rules/workflow/task-provenance.js";
import { CompletionProgramSampleSchema, ExtractedFieldSchema, MemberPlanEntrySchema, PreviewRecordSchema } from "../../../src/models/workflow/completion.js";
import { InputParserSpecSchema, ParsedInputEntrySchema, SurfaceFieldSchema, TextTemplateSchema, UploadFieldSpecSchema, WorkflowSurfacesSchema } from "../../../src/models/workflow/ingress.js";
import { DetailProjectionSpecRuntimeSchema, SurfaceShapeSchema, WorkflowCapabilitiesSchema } from "../../../src/models/workflow/presentation.js";
import { RetryPolicySchema } from "../../../src/models/sessions/session.js";
import { FreshnessPolicySchema, SubjectBindingSpecSchema } from "../../../src/models/task/task-contract.js";
import { UiVerificationEvidenceManifestSchema, UiVerificationScenarioSchema } from "../../../src/models/ui/contracts.js";
import { CRM_ONBOARDING_DISPLAYED_EID, CrmOnboardingDatesReadSchema, CrmOnboardingRecordReadSchema, CrmSubjectBindingSchema } from "../../../src/models/ui/crm-onboarding.js";
import { SecretAvailabilitySchema } from "../../../src/models/config/secrets.js";
import { DiagnosticBundleSchema } from "../../../src/models/trust/diagnostic.js";
import { ActionEvidenceSchema, EvidenceFactSchema, RunEvidenceReceiptSchema } from "../../../src/models/trust/evidence.js";
import { FailureRecordSchema } from "../../../src/models/trust/failure.js";
import { PREFLIGHT_SCENARIO_MANIFESTS } from "../../../src/models/trust/preflight-scenarios.js";
import { ScenarioManifestSchema } from "../../../src/models/trust/scenario.js";
import { DryRunScenarioResultSchema } from "../../../src/models/trust/dry-run-scenario-result.js";
import { CRM_UI_REGISTRY } from "../../../src/backend/systems/crm/driver/ui-registry.js";
import { UCPATH_UI_REGISTRY } from "../../../src/backend/systems/ucpath/driver/ui-registry.js";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import { UUID_1, UUID_2, UUID_3, HASH_A, HASH_B, NOW, CLOCK, RUN_CHECKPOINT, FAILURE, RUN_SCHEMAS, TERMINAL_SCHEMAS } from "./boundary-run-fixtures.js";
import { STORAGE_SCHEMAS } from "./boundary-storage-fixtures.js";
import { COMMAND_AND_WRITE_SCHEMAS } from "./boundary-write-fixtures.js";

const STABLE_RECORD_ID = `${"c".repeat(64)}#oath-signature#1`;
const PREVIEW_RECORD = {
  recordId: STABLE_RECORD_ID,
  sourceArtifactId: "11111111-1111-4111-8111-111111111111",
  page: 1,
  fields: [{ key: "employee-id", value: { state: "present", text: "10873698" } }],
};
const APPROVE_CONTEXT = {
  parentRunId: "22222222-2222-4222-8222-222222222222",
  parentItemId: "33333333-3333-4333-8333-333333333333",
  intakeSessionId: "11111111-1111-4111-8111-111111111111",
  sourceArtifactId: "11111111-1111-4111-8111-111111111111",
  approvedBy: "local-operator",
  approvedAt: "2026-07-31T17:00:00.000Z",
};
const PERSON_LOOKUP_PARSER = {
  split: { kind: "delimited", delimiters: [";", "\n"] },
  rules: [
    { when: { kind: "pattern", pattern: "eid" }, emit: "emplId" },
    { when: { kind: "otherwise" }, emit: "name" },
  ],
  constants: [{ field: "keepNonHdh", value: { kind: "boolean", value: false } }],
};

const UI_EVIDENCE = JSON.parse(readFileSync(
  join(REPO_ROOT, "tests/support/fixtures/ui/ucpath/person-org.fixture.json"),
  "utf8",
)) as unknown;

const RECEIPT = {
  composition: 5,
  receiptId: UUID_1, runId: UUID_2, traceId: "on-120000-2222", workflowId: "onboarding", attempt: 1,
  generatedAt: NOW, descriptorFingerprint: HASH_A, configFingerprint: HASH_A,
  retryOf: { state: "absent" }, failure: { state: "absent" }, input: [], observations: [], decisions: [],
  actions: [], verification: [{ id: UUID_3, obligation: "run.completed", mandatory: true, verdict: "verified", evidence: [`observation:${UUID_2}`] }],
  output: [], reuse: [], warnings: [], confidence: "verified", result: "verified-done",
};
const EVIDENCE_FACT = {
  id: UUID_1,
  field: "employeeId",
  mandatory: true,
  state: "satisfied",
  source: { kind: "system", taskId: "ucpath/search-person", observedAt: NOW },
  value: { state: "transformed", key: "employeeId", classification: "direct-identifier", transform: "last4", value: "1234" },
};
const ACTION_EVIDENCE = {
  id: UUID_1,
  taskId: "ucpath/search-person",
  kind: "external-read",
  writeState: "not-attempted",
  occurredAt: NOW,
};
const BOOTSTRAP = {
  wireVersion: 1, appVersion: "1.0.0", descriptorHash: HASH_A, settingsSchemaHash: HASH_B, protectedSchemaHash: HASH_A,
  projectionGeneration: 1, actor: { id: "local-operator", label: "Local operator" },
  serverClock: { now: NOW, zone: "America/Los_Angeles" },
  storage: { authority: "healthy" }, workflows: [],
};
const DAY = {
  day: "2026-07-31", descriptorHash: HASH_A, projectionGeneration: 1, snapshotCursor: "pc:1",
  monthCounts: [], workflowCounts: [], statusCounts: [], queueSurfaces: [], workerCards: [], workerAuthority: { state: "present", members: [] }, workerPools: [],
};
const DETAIL = {
  runId: UUID_1, rowRevision: 1, panelKind: "run",
  header: { runId: UUID_1, traceId: "on-120000-1111", workflowId: "onboarding", actorId: "local-operator", title: "Run", status: "running", attempt: 1 },
  timeline: { events: [] }, gate: { state: "absent", reason: "no gate" },
  outcome: { state: "absent", reason: "active" }, context: { dataFacts: 0, evidenceFacts: 0, attempts: 1 },
  availableSections: ["logs"],
};
const ARTIFACT = { state: "missing", artifactId: UUID_1, reason: "not captured" };
const ARTIFACT_REF = {
  artifactId: UUID_1, sha256: HASH_A, byteLength: 10, sensitivity: "redacted", redaction: "applied",
  mediaKind: "image", mediaType: "image/png", width: 10, height: 10,
};

const requestedCapabilities = ["dashboard.serve"] as const;
const preflightObservations = requiredPreflightChecks(requestedCapabilities).map((check) => ({
  check, state: "healthy" as const, summary: `${check} healthy`,
}));
const PREFLIGHT_REPORT = buildPreflightReport({
  configFingerprint: HASH_A, requestedCapabilities, observations: preflightObservations, clock: CLOCK,
});

const CRM_SUBJECT_BINDING = CrmSubjectBindingSchema.parse({
  state: "displayed-record",
  observationId: CRM_ONBOARDING_DISPLAYED_EID,
  expectedEid: "10873698",
  observedEid: "10873698",
});
const CRM_RECORD_READ = CrmOnboardingRecordReadSchema.parse({
  binding: CRM_SUBJECT_BINDING,
  output: {
    state: "found",
    record: {
      recordId: "ONB-40213",
      emplId: "10873698",
      fullName: "Fixture, Person",
      rawStage: "Completed",
    },
  },
});
const CRM_DATES_READ = CrmOnboardingDatesReadSchema.parse({
  binding: CRM_SUBJECT_BINDING,
  output: {
    emplId: "10873698",
    state: "read", employmentDate: "2026-07-15", oathDate: null, reason: "",
  },
});

export interface BoundarySchemaFixture {
  readonly name: string;
  readonly schema: z.ZodType;
  readonly fixtures: readonly unknown[];
  readonly openFixturePaths?: readonly string[];
}

export const BOUNDARY_SCHEMA_FIXTURES: readonly BoundarySchemaFixture[] = [
  ...STORAGE_SCHEMAS,
  { name: "SchemaBoundCanonicalValue", schema: SchemaBoundCanonicalValueSchema, fixtures: [{ schemaHash: HASH_A, value: "approved" }] },
  { name: "ExtractedField", schema: ExtractedFieldSchema, fixtures: [
    { key: "employee-id", value: { state: "present", text: "10873698" } },
    { key: "signature", value: { state: "absent" } },
  ] },
  { name: "PreviewRecord", schema: PreviewRecordSchema, fixtures: [PREVIEW_RECORD] },
  { name: "MemberPlanEntry", schema: MemberPlanEntrySchema, fixtures: [
    { recordId: STABLE_RECORD_ID, itemId: UUID_1, parentRunId: UUID_2, delegatedRunId: UUID_3, sourceArtifactId: UUID_1, subject: { kind: "eid", emplId: "10873698" } },
    { recordId: STABLE_RECORD_ID, itemId: UUID_1, parentRunId: UUID_2, delegatedRunId: UUID_3, sourceArtifactId: UUID_1, subject: { kind: "name", name: "Sampleworker, Casefixture" } },
  ] },
  { name: "CompletionProgramSample", schema: CompletionProgramSampleSchema, fixtures: [
    { mode: "staged-fanout", record: PREVIEW_RECORD, context: APPROVE_CONTEXT, document: { sourceArtifactId: UUID_1, intakeSessionId: UUID_2, context: APPROVE_CONTEXT } },
    { mode: "complete-then-enqueue", plan: { recordId: STABLE_RECORD_ID, itemId: UUID_1, parentRunId: UUID_2, delegatedRunId: UUID_3, sourceArtifactId: UUID_1, subject: { kind: "eid", emplId: "10873698" } } },
  ] },
  { name: "TextTemplate", schema: TextTemplateSchema, fixtures: [{ segments: [
    { kind: "literal", text: "Uploaded " },
    { kind: "count", field: "pages", singular: "page", plural: "pages" },
    { kind: "field", field: "documentName" },
  ] }] },
  { name: "SurfaceField", schema: SurfaceFieldSchema, fixtures: [
    { field: "name", value: { kind: "text", text: "Sampleworker, Casefixture" } },
    { field: "keepNonHdh", value: { kind: "boolean", value: false } },
    { field: "pages", value: { kind: "count", value: 2 } },
  ] },
  { name: "InputParserSpec", schema: InputParserSpecSchema, fixtures: [PERSON_LOOKUP_PARSER] },
  { name: "ParsedInputEntry", schema: ParsedInputEntrySchema, fixtures: [
    { index: 0, sourceText: "10873698", fields: [{ field: "emplId", value: { kind: "text", text: "10873698" } }] },
  ] },
  { name: "UploadFieldSpec", schema: UploadFieldSpecSchema, fixtures: [
    { kind: "text", field: "documentName", label: "Document", required: true },
    { kind: "boolean", field: "keepNonHdh", label: "Keep non-HDH", initial: false },
    { kind: "select", field: "mode", label: "Mode", required: true, options: [{ value: "sign", label: "Sign" }] },
  ] },
  { name: "WorkflowSurfaces", schema: WorkflowSurfacesSchema, fixtures: [
    {},
    { inputRun: { placeholder: "Enter EIDs or names", parser: PERSON_LOOKUP_PARSER, supportsDryRun: true } },
    { uploadRun: {
      title: { segments: [{ kind: "literal", text: "Upload packet" }] },
      fields: [{ kind: "text", field: "documentName", label: "Document", required: true }],
      accepts: [{ mediaType: "application/pdf", extensions: [".pdf"], maxBytes: 10_000_000 }],
      successMessage: { segments: [{ kind: "literal", text: "Queued" }] },
    } },
  ] },
  { name: "SurfaceShape", schema: SurfaceShapeSchema, fixtures: [{ shape: "single" }, { resolveShape: "by-input" }] },
  { name: "WorkflowCapabilities", schema: WorkflowCapabilitiesSchema, fixtures: [
    { review: false, editData: true },
    { review: true, editData: true, delegationDisplay: "inline" },
  ] },
  { name: "DetailProjectionSpecRuntime", schema: DetailProjectionSpecRuntimeSchema, fixtures: [
    { key: "result-name", label: "Name", source: { kind: "result", fieldPath: "activeStatus.details.name" }, display: "text", when: { source: { kind: "input", fieldPath: "mode" }, equals: "match" } },
    { key: "search", label: "Search", source: { kind: "input-title" }, display: "text" },
    { key: "resolved-eid", label: "EID", source: { nodeId: "searching", fieldPath: "selection.selected" }, display: "eid" },
  ] },
  ...RUN_SCHEMAS,
  { name: "RetryPolicy", schema: RetryPolicySchema, fixtures: [{ attempts: 2, backoffMs: 500, retryOn: "transient" }] },
  { name: "ProviderRequestEnvelope", schema: ProviderRequestEnvelopeSchema, fixtures: [{ capability: "geocode.census", payload: { schemaHash: HASH_A, value: {} } }], openFixturePaths: ["payload.value"] },
  { name: "ProviderResponseEnvelope", schema: ProviderResponseEnvelopeSchema, fixtures: [{ state: "unavailable", reason: { code: "adapter-unavailable", message: "not connected" } }] },
  { name: "ProviderAdapterOutcome", schema: ProviderAdapterOutcomeSchema, fixtures: [{ response: { state: "unavailable", reason: { code: "adapter-unavailable", message: "not connected" } }, evidence: { summary: "synthetic", capturedAt: NOW } }] },
  ...COMMAND_AND_WRITE_SCHEMAS,
  ...TERMINAL_SCHEMAS,
  { name: "BoundaryFailure", schema: BoundaryFailureSchema, fixtures: [{ kind: "boundary-failure", source: "config", summary: "invalid config", issues: [{ path: ["urls"], code: "invalid", message: "invalid URL" }] }] },
  { name: "ClassifiedDiagnosticValue", schema: ClassifiedDiagnosticValueSchema, fixtures: [{ key: "state", classification: "safe-diagnostic", transform: "allow", value: "healthy" }] },
  { name: "RedactionResult", schema: RedactionResultSchema, fixtures: [{ fields: [], warnings: [] }] },
  { name: "PreflightObservation", schema: PreflightObservationSchema, fixtures: [preflightObservations[0]] },
  { name: "PreflightResult", schema: PreflightResultSchema, fixtures: [PREFLIGHT_REPORT.results[0]] },
  { name: "PreflightReport", schema: PreflightReportSchema, fixtures: [PREFLIGHT_REPORT] },
  { name: "RuntimeEnvironmentRegistry", schema: RuntimeEnvironmentRegistrySchema, fixtures: [RUNTIME_ENVIRONMENT_REGISTRY] },
  { name: "RuntimeDependencyRegistry", schema: RuntimeDependencyRegistrySchema, fixtures: [RUNTIME_DEPENDENCY_REGISTRY] },
  { name: "FreshnessPolicy", schema: FreshnessPolicySchema, fixtures: [{ defaultMaxAgeMs: 0, byField: [{ path: "eid", maxAgeMs: 0 }] }] },
  { name: "DataPoint", schema: DataPointSchema, fixtures: [{ direction: "read", field: "record", value: { eid: "10873698" } }], openFixturePaths: ["value"] },
  { name: "RecordedDataPoint", schema: RecordedDataPointSchema, fixtures: [{ direction: "read", field: "record", value: { eid: "10873698" }, execution: { runId: UUID_1, traceId: "pl-120000-aaaa", attempt: 1, workflowId: "person-lookup", nodeId: "searching", taskId: "ucpath/search-person-org" }, recordedAt: NOW }], openFixturePaths: ["value"] },
  { name: "TaskProvenanceResult", schema: TaskProvenanceResultSchema, fixtures: [{ points: [{ direction: "read", field: "record", value: { eid: "10873698" }, execution: { runId: UUID_1, traceId: "pl-120000-aaaa", attempt: 1, workflowId: "person-lookup", nodeId: "searching", taskId: "ucpath/search-person-org" }, recordedAt: NOW }], provenance: [{ path: "record.eid", source: "live", observedAt: NOW, originalObservedAt: NOW }] }], openFixturePaths: ["points.0.value"] },
  { name: "TaskUpstreamCheckpointEvidence", schema: TaskUpstreamCheckpointEvidenceSchema, fixtures: [{ checkpoints: [RUN_CHECKPOINT] }], openFixturePaths: ["checkpoints.0.output.value"] },
  { name: "SubjectBindingSpec", schema: SubjectBindingSpecSchema, fixtures: [
    { kind: "none", reason: "global read" },
    { kind: "person", expected: { fromInput: "eid", identity: "eid" }, observe: "ucpath.person-org.displayed-eid", match: "normalized-exact-eid", requiredAt: "before-subject-read" },
    { kind: "artifact", expected: { fromInput: "artifactId", identity: "artifact-id" }, observe: "onbase.import.staged-artifact", match: "exact", requiredAt: "after-prepare-before-fence" },
  ] },
  { name: "UiVerificationEvidenceManifest", schema: UiVerificationEvidenceManifestSchema, fixtures: [UI_EVIDENCE] },
  { name: "UiVerificationScenario", schema: UiVerificationScenarioSchema, fixtures: [...UCPATH_UI_REGISTRY.scenarios, ...CRM_UI_REGISTRY.scenarios] },
  { name: "CrmSubjectBinding", schema: CrmSubjectBindingSchema, fixtures: [CRM_SUBJECT_BINDING] },
  { name: "CrmOnboardingRecordRead", schema: CrmOnboardingRecordReadSchema, fixtures: [CRM_RECORD_READ] },
  { name: "CrmOnboardingDatesRead", schema: CrmOnboardingDatesReadSchema, fixtures: [CRM_DATES_READ] },
  { name: "SecretAvailability", schema: SecretAvailabilitySchema, fixtures: [{ name: "ucpathPassword", source: "protected-store", state: "unknown", diagnostic: "registered source could not be read" }] },
  { name: "TestTargetRegistry", schema: TestTargetRegistrySchema, fixtures: [TEST_TARGET_REGISTRY] },
  { name: "ScenarioManifest", schema: ScenarioManifestSchema, fixtures: [PREFLIGHT_SCENARIO_MANIFESTS[0]], openFixturePaths: ["input"] },
  { name: "DryRunScenarioResult", schema: DryRunScenarioResultSchema, fixtures: [
    {
      resultId: UUID_1,
      scenarioId: "separations-kuali-finalization/dry-run",
      workflow: "separations-kuali-finalization",
      subjectLabel: "finalization-canary",
      manifestDigest: HASH_A,
      verdict: "met",
      assertions: [{ assertionId: "nodes-reached", verdict: "met", reason: "reached-declared-nodes" }],
      wallTimeMs: 12_345,
      recordedAt: NOW,
      execution: { state: "started", runId: UUID_2, traceId: "sep-120000-2222" },
    },
    {
      resultId: UUID_3,
      scenarioId: "separations-kuali-finalization/dry-run",
      workflow: "separations-kuali-finalization",
      subjectLabel: "finalization-canary",
      manifestDigest: HASH_A,
      verdict: "blocked",
      assertions: [{ assertionId: "subject-available", verdict: "blocked", reason: "subject-unavailable" }],
      wallTimeMs: 0,
      recordedAt: NOW,
      execution: { state: "not-started", reason: "subject-unavailable" },
    },
  ] },
  { name: "FailureRecord", schema: FailureRecordSchema, fixtures: [FAILURE] },
  { name: "DiagnosticBundle", schema: DiagnosticBundleSchema, fixtures: [{ bundleId: UUID_1, runId: UUID_2, origin: { kind: "operator-request", requestedBy: "local-operator" }, createdAt: NOW, contentDigest: HASH_A, configFingerprint: HASH_A, descriptorFingerprint: HASH_B, redaction: { fields: [], warnings: [] }, attachments: [], retention: { kind: "pinned", reason: "fix" } }] },
  { name: "EvidenceFact", schema: EvidenceFactSchema, fixtures: [EVIDENCE_FACT] },
  { name: "ActionEvidence", schema: ActionEvidenceSchema, fixtures: [ACTION_EVIDENCE] },
  { name: "RunEvidenceReceipt", schema: RunEvidenceReceiptSchema, fixtures: [RECEIPT] },
  { name: "FrontendBootstrap", schema: FrontendBootstrapWireSchema, fixtures: [BOOTSTRAP] },
  { name: "DiagnosticBundleWire", schema: DiagnosticBundleWireSchema, fixtures: [{ bundleId: UUID_1, capturedAt: NOW, byteSize: 0, contentDigest: HASH_A, redaction: { fields: [], warnings: [] }, contents: [] }] },
  { name: "DashboardDay", schema: DashboardDayWireSchema, fixtures: [DAY] },
  { name: "RunDetail", schema: RunDetailWireSchema, fixtures: [DETAIL] },
  { name: "RunDetailSectionResponse", schema: RunDetailSectionResponseSchema, fixtures: [{ section: "logs", payload: { runId: UUID_1, notes: [], nextCursor: { state: "absent", reason: "end-of-page" } } }] },
  { name: "ArtifactRef", schema: ArtifactRefWireSchema, fixtures: [ARTIFACT_REF] },
  { name: "CapturePointer", schema: CapturePointerWireSchema, fixtures: [{ artifactId: UUID_1, dimensions: { state: "missing", reason: "not captured" } }] },
  { name: "ArtifactResource", schema: ArtifactResourceWireSchema, fixtures: [ARTIFACT] },
  { name: "DashboardStreamEnvelope", schema: DashboardStreamEnvelopeSchema, fixtures: [{ type: "health", state: "live" }] },
];
