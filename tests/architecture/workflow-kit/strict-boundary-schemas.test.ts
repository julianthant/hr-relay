import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { z } from "zod";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";
import { BOUNDARY_SCHEMA_FIXTURES } from "./boundary-schema-fixtures.js";
import { assertDiscoveredBoundarySchemasAreStrict, strictnessViolations } from "./boundary-schema-scan.js";

type Segment = string | number;
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function objectPaths(value: unknown, path: readonly Segment[] = []): readonly (readonly Segment[])[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => objectPaths(item, [...path, index]));
  if (!isObject(value)) return [];
  return [path, ...Object.entries(value).flatMap(([key, child]) => objectPaths(child, [...path, key]))];
}
function addUnknown(value: unknown, target: readonly Segment[], depth = 0): unknown {
  if (depth === target.length) return { ...(value as Record<string, unknown>), unexpectedBoundaryKey: true };
  const segment = target[depth];
  if (typeof segment === "number") return (value as unknown[]).map((child, index) => index === segment ? addUnknown(child, target, depth + 1) : child);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) =>
    key === segment ? [key, addUnknown(child, target, depth + 1)] : [key, child]
  ));
}
function pathText(path: readonly Segment[]): string {
  return path.map(String).join(".");
}

const EXPORTED_OPERATIONAL_INTERFACE_ALLOWLIST = new Set([
  // These relocated pure modules expose in-process repository and schema-walk
  // shapes. Durable event and validation values retain their own schemas.
  "src/models/events/timeline.ts:TimelineRepository",
  "src/models/validation/contract-boundary.ts:ContractSchemaLeaf",
  "src/models/validation/proof-shape.ts:ProofShapeField",
  "src/models/validation/proof-shape.ts:ProofShape",
  "src/models/validation/rerun-values.ts:RerunMappingView",
  "src/models/validation/schema-path.ts:ResolvedSchemaPath",
  "src/models/validation/schema-path.ts:SchemaPathFailure",
  // In-process transaction/reader methods, not wire data. Their values and receipts are strict schemas.
  // In-process credential authority port: methods consume and return schema-derived data.
  "src/models/config/credential-store.ts:CredentialStore",
  "src/backend/app/composition/runtime-composition.ts:RebuildRuntimeStart",
  // The dashboard composition seam handed to the CLI (1g): a process-lifetime
  // handle (port + stop), operational like RebuildRuntimeStart, not wire data.
  "src/backend/app/composition/runtime-composition.ts:RunningDashboard",
  // The injected subscription function and disposer remain in-process and cannot be schema-described.
  "src/backend/app/composition/runtime-composition.ts:RuntimeShutdownSignals",
  "src/rules/validation/canonical-json.ts:JsonObject",
  "src/rules/time/clock.ts:Clock",
  "src/rules/time/clock.ts:TestClock",
  // The id source is injected exactly like the clock, and for the same reason:
  // a value the caller cannot pin makes a durable record unassertable.
  "src/rules/identity/identifiers.ts:IdFactory",
  "src/models/preflight/preflight.ts:BuildPreflightReportInput",
  // The deadline scheduler is an injected process-timer surface: it carries
  // callbacks and cancellation functions, never durable or wire data.
  "src/models/preflight/preflight.ts:PreflightDeadlineHandle",
  "src/models/preflight/preflight.ts:PreflightDeadlineScheduler",
  "src/models/preflight/preflight.ts:PreflightRunner",
  // In-process admission capability consumes a strict retained preflight report.
  "src/rules/preflight/preflight-admission.ts:PreflightAdmission",
  "src/models/preflight/preflight.ts:PreflightRunnerContext",

  "src/models/workflow/node-condition.ts:NodeConditionOperandSpec",
  "src/models/workflow/node-condition.ts:NodeConditionSpec",
  "src/models/ui/driver.ts:MutationCapability",
  "src/models/ui/driver.ts:CommitCapableSystemDriver",
  "src/models/ui/driver.ts:SystemDriver",
  "src/models/ui/ucpath-person-org.ts:UcpathPersonOrgScreens",
  "src/models/ui/ucpath-person-org.ts:UcpathPersonOrgStates",
  "src/models/ui/ucpath-person-org.ts:UcpathPersonOrgFields",
  "src/models/ui/ucpath-person-org.ts:UcpathPersonOrgObservations",
  "src/models/ui/ucpath-person-org.ts:UcpathPersonOrgDriver",

  "src/models/ui/ucpath-smart-hr-termination.ts:UcpathSmartHrScreens",
  "src/models/ui/ucpath-smart-hr-termination.ts:UcpathSmartHrStates",
  "src/models/ui/ucpath-smart-hr-termination.ts:UcpathSmartHrObservations",
  "src/models/ui/ucpath-smart-hr-termination.ts:UcpathSmartHrTerminationDriver",

  "src/models/ui/ucpath-emergency-contact.ts:UcpathEmergencyContactDriver",
  "src/models/ui/ucpath-emergency-contact.ts:UcpathContactObservations",
  "src/models/ui/ucpath-driver.ts:UcpathStoreDriver",
  "src/models/task/task-contract.ts:ReadTaskContract",
  "src/models/task/task-contract.ts:PrepareTaskContract",
  "src/models/task/task-contract.ts:CommitTaskContract",
  "src/models/task/task-contract.ts:SealedReadContract",
  "src/models/task/task-contract.ts:SealedPrepareContract",
  "src/models/task/task-contract.ts:SealedCommitContract",
  "src/models/task/task-contract.ts:AnyReadTaskContract",
  "src/models/task/task-contract.ts:AnyPrepareTaskContract",
  "src/models/task/task-contract.ts:AnyCommitTaskContract",
  "src/models/task/task-contract.ts:AnyTaskContract",
  "src/models/task/write-safety.ts:CanonicalJsonSchema",
  "src/models/task/write-safety.ts:ProbeVerdict",
  "src/models/task/write-safety.ts:ProofCheck",
  "src/models/task/write-safety.ts:ReceiptCheck",
  "src/models/task/write-safety.ts:SaveVerifyCheck",
  "src/models/task/write-safety.ts:UploadVerifyCheck",
  "src/models/task/write-safety.ts:CompletionCheck",
  "src/models/task/write-safety.ts:Idempotency",
  "src/models/task/write-safety.ts:WriteSafety",
  "src/rules/identity/ids.ts:LiteralTaskId",
  "src/models/sessions/session.ts:SessionNeed",
  // Graph bind, choose and resolve functions are generic in-process values; crossing data uses strict schemas.
  "src/models/workflow/canonical-input.ts:CanonicalInputSchema",

  "src/models/config/test-data.ts:TestDataLocalInputEntry",
  "src/models/config/test-data.ts:TestDataInputSource",
  "src/models/workflow/graph.ts:ProofOf",
  "src/models/workflow/graph.ts:WorkflowRef",
  "src/models/workflow/graph.ts:AnyWorkflowRef",
  "src/models/workflow/graph.ts:RuntimeScope",
  "src/models/workflow/graph.ts:WorkflowGateSource",
  "src/models/workflow/graph.ts:ExternalGateSource",
  "src/models/workflow/graph.ts:GraphNodeBase",
  "src/models/workflow/graph.ts:TaskStepNode",
  "src/models/workflow/graph.ts:TypedTransactionOutcome",
  "src/models/workflow/graph.ts:TransactionNode",
  "src/models/workflow/graph.ts:BranchNode",
  "src/models/workflow/graph.ts:ParallelNode",
  "src/models/workflow/graph.ts:ChildRunOutcome",
  "src/models/workflow/graph.ts:ChildRunNode",
  "src/models/workflow/graph.ts:OperatorGateNode",
  "src/models/workflow/graph.ts:ChildrenGateNode",
  "src/models/workflow/graph.ts:ExternalGateNode",
  "src/models/workflow/graph.ts:AnyGateNode",
  "src/models/workflow/graph.ts:RuntimeFlowNode",
  // Fan-out plans are generic in-process values; their durable manifests are schema-bound.
  "src/models/workflow/delegation.ts:PlannedChild",
  "src/models/workflow/delegation.ts:DelegationPlan",
  "src/models/workflow/delegation.ts:DelegationFanOutRequest",
  "src/models/workflow/delegation.ts:DelegationJoin",
  // Completion programs carry in-process derivation functions; crossing values remain schema-bound.
  "src/models/workflow/completion.ts:NamedPredicate",
  "src/models/workflow/completion.ts:PerRecordStage",
  "src/models/workflow/completion.ts:PerDocumentStage",
  "src/models/workflow/completion.ts:AnyFanOutStage",
  "src/models/workflow/completion.ts:FanOutStages",
  "src/models/workflow/completion.ts:StagedFanOut",
  "src/models/workflow/completion.ts:CompleteThenEnqueue",
  "src/models/workflow/completion.ts:CompletionProgram",
  "src/models/workflow/completion.ts:CompletionRevealKey",
  "src/models/workflow/completion.ts:SealedCompletionProgram",
  // Checkpoint load results are generic over the producing output schema.
  "src/models/workflow/checkpoint.ts:CheckpointLoad",
  "src/models/workflow/checkpoint.ts:ReplayedCheckpoint",
  "src/models/workflow/checkpoint.ts:FreshnessWalkInput",
  // Canonical fields carry coercion functions and their own schema, so no static data schema describes them.
  "src/models/fields/registry.ts:CanonicalField",
  "src/models/fields/cell-coercion.ts:CellLocation",
  // Intake projections carry a live schema and lookup function; their durable representation is schema-bound.
  "src/models/intake/projection.ts:IntakeProjection",
  // Validation inputs carry derivation functions and are consumed in-process.
  "src/models/intake/validate.ts:IntakeValidationInput",
  "src/models/intake/validate.ts:ValidatedRow",
  "src/models/intake/validate.ts:IntakeValidationResult",

  "src/models/intake/enqueue.ts:IntakeEnqueueSessionView",
  "src/models/intake/enqueue.ts:IntakeEnqueuePlan",
  "src/models/intake/enqueue.ts:IntakeEnqueuePlanInput",
  // Omission declarations carry producer functions and plans use Maps; crossing values have strict schemas.
  "src/models/workflow/step-omission.ts:StepOmissionProduceContext",
  "src/models/workflow/step-omission.ts:StepManualDeclaration",
  "src/models/workflow/step-omission.ts:StepOmissionSpec",
  "src/models/workflow/step-omission.ts:StepOmissionGraphView",
  "src/models/workflow/step-omission.ts:StepOmissionRefusal",
  "src/models/workflow/step-omission.ts:StepOmissionPlan",
  "src/models/workflow/step-omission.ts:StepOmissionCascadeRow",

  // Configuration derivation, version policy, and in-process credential and host adapters.
  "src/models/config/authority-schema-versions.ts:SupportedStoppedAuthoritySchemaVersion",
  "src/models/config/authority-schema-versions.ts:UpgradeableAuthoritySchemaVersion",
  "src/models/config/authority-schema-versions.ts:OpenableAuthoritySchemaVersion",
  "src/models/config/authority-schema-versions.ts:UnboundPredecessorAuthoritySchemaVersion",
  "src/models/config/authority-schema-versions.ts:BoundAuthoritySchemaVersion",
  "src/models/config/authority-schema-versions.ts:EvidenceSchemaAuthorityVersion",
  "src/models/config/authority-schema-versions.ts:RecognizedAuthoritySchemaVersion",
  "src/models/config/authority-schema-versions.ts:BaselineFromAuthoritySchemaVersion",
  "src/models/config/authority-schema-versions.ts:MaintenanceAuthoritySchemaVersion",
  "src/models/config/credential-store.ts:CredentialEntryWriter",
  "src/models/config/dashboard-workflow-sources.ts:WorkflowSourcePolicy",
  "src/models/config/define-runtime-isolation.ts:RuntimeIsolation",
  "src/backend/app/config/launch-workspace.ts:ApplicationDataHostFacts",
  // Catalog keys and derived display values, plus inputs to in-process projections.
  "src/models/dashboard/assistant/attachments.ts:AssistantAttachmentMediaType",
  "src/models/dashboard/assistant/proposals.ts:AssistantToolTier",
  "src/models/dashboard/assistant/shared.ts:AssistantFailureCode",
  "src/models/dashboard/explorer-review-spec.ts:ExplorerSpecGate",
  "src/models/dashboard/projection.ts:QueueRecordMember",
  "src/models/dashboard/subscription.ts:NotificationArrival",
  "src/models/dashboard/workbook-library.ts:WorkflowWorkbookRequirementInput",
  "src/models/dashboard/workbook-library.ts:WorkflowWorkbookSelectionInput",
  "src/models/dashboard/workbook-library.ts:WorkbookCompatibilitySource",
  "src/models/failures/error-catalog.ts:ErrorCatalogCode",
  "src/models/failures/error-catalog.ts:ErrorCatalogFailure",
  "src/models/failures/error-catalog.ts:ErrorCatalogMessage",
  "src/models/failures/error-catalog.ts:ErrorCatalogFormattingFault",
  "src/models/failures/error-catalog.ts:ErrorCatalogResolution",
  "src/models/failures/error-origins.ts:ErrorOriginKey",
  "src/models/failures/error-origins.ts:ErrorOriginSelection",
  "src/models/failures/error-origins.ts:ErrorCause",
  "src/models/fields/workbook-fields.ts:SpreadsheetFieldType",
  "src/models/fields/workbook-fields.ts:SpreadsheetField",
  "src/models/notifications/notifications.ts:NotificationPark",
  "src/models/notifications/notifications.ts:NotificationStandingSources",
  // Operation arguments, rule results, and aliases of existing command, profile, and run schemas.
  "src/models/profiles/profile.ts:ProfileDetailsChange",
  "src/models/profiles/profile.ts:ProfileDetailsPatch",
  "src/models/profiles/profile.ts:ProfileDetailsRefusalCode",
  "src/models/profiles/profile.ts:ProfileOperation",
  "src/models/profiles/public-profile.ts:ProfileRequestKind",
  "src/models/profiles/public-profile.ts:ProfilePendingState",
  "src/models/profiles/public-profile.ts:ProfilePendingOperation",
  "src/models/run/result.ts:RunPreviewResult",
  "src/models/run/result.ts:RunPreviewStep",
  "src/models/run/result.ts:DelegationEvidenceResolution",
  "src/models/storage/evidence-schema-admission.ts:EvidenceSchemaReader",
  "src/backend/storage/sqlite/run-store-contracts.ts:RunAdmission",
  "src/rules/commands/command-lifecycle.ts:CommandEffect",
  "src/rules/commands/command-lifecycle.ts:NativeCommandAudit",
  "src/rules/commands/command-lifecycle.ts:BulkChildClass",
  "src/rules/commands/command-lifecycle.ts:CommandRowCurrent",
  "src/rules/commands/command-lifecycle.ts:CommandRowEvent",
  "src/rules/commands/command-lifecycle.ts:CommandRowStep",
  "src/rules/commands/commands.ts:CapacityRequest",
  "src/rules/write-safety/write-transitions.ts:WriteStateKey",
  "src/rules/write-safety/write-transitions.ts:WriteEvent",
  "src/rules/write-safety/write-transitions.ts:WriteEventType",
  "src/rules/write-safety/write-transitions.ts:WriteRefusal",
  "src/rules/write-safety/write-transitions.ts:WriteTransition",
  // Route dependencies, request adapters, and Hono composition types.
  "src/backend/transports/http/routes/activity-types.ts:ActivityRouteDeps",
  "src/backend/transports/http/routes/api-types.ts:DashboardAppDeps",
  "src/backend/transports/http/routes/api-types.ts:DashboardApp",
  "src/backend/transports/http/routes/chatgpt-account.ts:ChatGptAccountRouteDeps",
  "src/backend/transports/http/routes/commands-types.ts:CommandsRouteDeps",
  "src/backend/transports/http/routes/explorer-types.ts:ExplorerRouteDeps",
  "src/backend/transports/http/routes/intake-types.ts:IntakeRouteDeps",
  "src/backend/transports/http/routes/ocr.ts:OcrRouteDeps",
  "src/backend/transports/http/routes/operator-mutation-ingress.ts:OperatorIngressBodyPolicy",
  "src/backend/transports/http/routes/queue-types.ts:QueueDayRequest",
  "src/backend/transports/http/routes/queue-types.ts:QueueRouteDeps",
  "src/backend/transports/http/routes/run-detail-types.ts:RunDetailRouteDeps",
  "src/backend/transports/http/routes/settings-preflight-types.ts:SettingsPreflightRouteDeps",
  "src/backend/transports/http/routes/settings-types.ts:SettingsRouteDeps",
  "src/backend/transports/http/routes/shell-types.ts:ShellRouteDeps",
  "src/backend/transports/http/routes/storage-types.ts:StorageRouteDeps",
  "src/backend/transports/http/routes/trust-types.ts:TrustRouteDeps",
  "src/backend/transports/http/routes/verified-byte-response.ts:VerifiedByteRouteProfile",
  "src/backend/transports/http/routes/verified-byte-response.ts:VerifiedByteResponseInput",
  "src/backend/transports/http/routes/workbooks.ts:WorkbooksRouteDeps",
  // Browser adapter ports and their in-process arguments and results.
  "src/models/systems/sharepoint/workbook-download.ts:SharePointBrowserTransferInput",
  "src/models/systems/sharepoint/workbook-download.ts:SharePointBrowserTransferResult",
  "src/models/systems/sharepoint/workbook-download.ts:SharePointBrowserTransport",
  "src/models/ui/i9-creation.ts:I9CreationDriver",
  "src/models/ui/i9.ts:I9Driver",
  "src/models/ui/onbase.ts:OnbaseDriver",
  "src/models/ui/ucpath-hire.ts:UcpathHireDriver",
  "src/models/ui/ucpath-paypath.ts:UcpathPayPathObservations",
  "src/models/ui/ucpath-paypath.ts:UcpathPayPathRefusalCode",
  "src/models/ui/ucpath-paypath.ts:UcpathPayPathDriver",
  // In-process workflow registration, derived views, and ingress preparation.
  "src/models/workflow/dry-run.ts:DryRunBinding",
  "src/models/workflow/dry-run.ts:DryRunScope",
  "src/models/workflow/graph.ts:ChildRunIdentityContext",
  "src/models/workflow/ingress.ts:TypedDateControl",
  "src/models/workflow/ingress.ts:TypedInputDraft",
  "src/models/workflow/presentation.ts:OperatorFieldDisplay",
  "src/models/workflow/presentation.ts:WorkflowOperatorField",
  "src/models/workflow/review-spec.ts:WorkflowStepReview",
  "src/models/workflow/step-omission.ts:StepOmissionInput",
  "src/models/workflow/step-omission.ts:StepManualIssue",
  "src/workflow-kit/validation/workflow-module-audit.ts:WorkflowModuleBindingView",
  "src/workflow-kit/validation/workflow-module-audit.ts:WorkflowDefinitionModuleView",
  "src/workflow-kit/validation/workflow-module-audit.ts:WorkflowDefinitionRegistration",
  "src/workflow-kit/validation/workflow-module-audit.ts:WorkflowIntakeView",
  "src/workflow-kit/validation/workflow-module-audit.ts:WorkflowRoleView",
]);

// These four existing pure implementations inspect Zod internals or freeze a
// generic result; their assertions do not admit unschematized boundary data.
const ZOD_INTROSPECTION_IMPLEMENTATIONS = new Set([
  "src/models/validation/canonical-input-schema.ts",
  "src/models/validation/contract-boundary.ts",
  "src/models/validation/proof-shape.ts",
  "src/models/validation/schema-path.ts",
]);

const REVIEWED_SYNTAX_SITES = new Map<string, readonly string[]>([
  // Lossless query collection precedes strict parsing; facet keys are fixed by the projection.
  ["src/backend/transports/http/routes/search-schema.ts", ["Record<string, unknown>", "Record<string, unknown>", "key as keyof typeof raw"]],
  // HTTP failure projection reads metadata; settings reads keep decoded JSON unknown until validation.
  ["src/backend/transports/http/routes/failure-status.ts", ["Record<string, unknown>"]],
  ["src/backend/transports/http/routes/preflight-reads.ts", ["JSON.parse(raw) as unknown"]],
  ["src/backend/transports/http/routes/settings-preflight.ts", ["JSON.parse(text) as unknown"]],
  // An unavailable optional history service returns an explicit refusal.
  ["src/backend/transports/http/routes/storage.ts", [
    'ClearRunHistoryResultSchema.parse(deps.runHistory?.clear(request) ?? { state: "refused", commandId: request.commandId, reason: "unavailable" })',
    'ClearRunHistoryResultSchema.parse(deps.runHistory?.check(request) ?? { state: "refused", commandId: request.commandId, reason: "unavailable" })',
  ]],
  ["src/models/dashboard/activity.ts", ["key as keyof typeof reportIdentity"]],
  // These vocabularies come from local constants or existing schema options.
  ["src/models/dashboard/assistant/attachments.ts", [
    "Object.keys(ASSISTANT_ATTACHMENT_TYPES) as [AssistantAttachmentMediaType, ...AssistantAttachmentMediaType[]]",
  ]],
  ["src/models/dashboard/assistant/shared.ts", ["Object.keys(ASSISTANT_FAILURES) as [AssistantFailureCode, ...AssistantFailureCode[]]"]],
  ["src/models/dashboard/notification-wire.ts", [
    "NotificationTriggerEventSchema.options.map(option => option.shape.kind.value) as [string, ...string[]]",
  ]],
  // These provider response arms retain extension fields during replay.
  ["src/models/dashboard/assistant/messages.ts", [
    'z.object({ type: z.literal("output_text"), text: z.string().min(1).max(8000) })',
    'z.object({ type: z.literal("summary_text"), text: z.string().max(32_000) })',
    'z.object({ type: z.literal("message"), id: z.string().min(1).max(256).optional(), role: z.literal("assistant"),'
      + ' status: z.literal("completed"), content: z.array(z.object({ type: z.literal("output_text"), text: z.string().min(1).max(8000) }).passthrough()).min(1).max(8), })',
    'z.object({ type: z.literal("reasoning"), id: z.string().min(1).max(256), status: z.literal("completed").optional(),'
      + ' summary: z.array(z.object({ type: z.literal("summary_text"), text: z.string().max(32_000) }).passthrough()).max(32), })',
  ].flatMap(object => [object, `${object}.passthrough()`])],
  // Missing sparse origins use the caller-authenticated event identity.
  ["src/models/events/data-observation-origin.ts", [
    "DataObservationOriginSchema.parse(stored ?? { runId: identity.runId, attempt: identity.attempt, spanPath: identity.spanPath,"
      + " nodeId: identity.nodeId, taskId: identity.taskId, field: point.field, path: [...path], })",
  ]],
  // Diagnostic probes classify a subset of response fields without admitting the response.
  ["src/models/events/debug-report.ts", [
    'z.object({ state: z.enum(["error", "failed", "refused", "rejected", "conflict", "unknown", "uncertain", "unavailable"]), code: z.string().optional() })',
    'z.object({ state: z.literal("signed-out"), remoteRevocation: z.literal("unconfirmed") })',
  ]],
  // Catalog lookup and native error dispatch preserve the relationship between known keys and values.
  ["src/models/failures/error-catalog.ts", [
    "Object.keys(ERROR_CATALOG) as [ErrorCatalogCode, ...ErrorCatalogCode[]]",
    "Object.freeze({ code, parameters: entry.parameters.parse(parameters) }) as ErrorCatalogFailure<Code>",
    "Object.freeze({ code, text: ERROR_CATALOG[code].text, parameters }) as ErrorCatalogMessage",
    "{ code, parameters } as ErrorCatalogFailure",
  ]],
  ["src/models/failures/error-origins.ts", [
    "code as OriginCode", "origin as (error: Error) => ErrorOriginSelection", "constructor as ErrorConstructor", "cause.errors as readonly unknown[]",
  ]],
  // Workflow schema introspection and shape construction operate on Zod definitions.
  ["src/models/workflow/step-omission.ts", [
    "check as z.core.$ZodCheckMinLengthDef", "check as z.core.$ZodCheckMaxLengthDef", "check as z.core.$ZodCheckLengthEqualsDef",
    "check as z.core.$ZodCheckStringFormatDef", "check as z.core.$ZodCheckNumberFormatDef", "check as z.core.$ZodCheckGreaterThanDef",
    "check as z.core.$ZodCheckMinLengthDef",
  ]],
  ["src/models/workflows/person-lookup/input.ts", [
    'Object.fromEntries(Object.entries(shape).map(([key, field]) => [key, field.unwrap()])) as { [Key in keyof Shape]: ReturnType<Shape[Key]["unwrap"]> }',
  ]],
]);

export function boundarySourceViolations(path: string, content: string): readonly string[] {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];
  const reviewed = [...REVIEWED_SYNTAX_SITES.get(path) ?? []];
  function report(node: ts.Node, message: string): void {
    const index = reviewed.length === 0 ? -1 : reviewed.indexOf(node.getText(source).replaceAll(/\s+/gu, " "));
    if (index === -1) violations.push(`${path}: ${message}`);
    else reviewed.splice(index, 1);
  }
  function visit(node: ts.Node): void {
    if (ts.isInterfaceDeclaration(node) && node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) {
      const identity = `${path}:${node.name.text}`;
      if (!EXPORTED_OPERATIONAL_INTERFACE_ALLOWLIST.has(identity)) violations.push(`${identity}: exported boundary interface has no schema`);
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword) violations.push(`${path}: any is forbidden at a boundary`);
    if (ts.isTypeAliasDeclaration(node) && node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) {
      const identity = `${path}:${node.name.text}`;
      const type = node.type;
      const schemaDerived = ts.isTypeReferenceNode(type) && ts.isQualifiedName(type.typeName)
        && ts.isIdentifier(type.typeName.left) && type.typeName.left.text === "z"
        && ["infer", "input", "output"].includes(type.typeName.right.text);
      if (!schemaDerived && !EXPORTED_OPERATIONAL_INTERFACE_ALLOWLIST.has(identity)
        && !(path === "src/rules/validation/canonical-json.ts" && node.name.text === "JsonValue")) {
        violations.push(`${identity}: exported boundary type is not schema-derived`);
      }
    }
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && node.typeName.text === "Record"
      && node.typeArguments?.length === 2) {
      const value = node.typeArguments[1];
      const proofShapeIntrospection = path === "src/models/validation/proof-shape.ts"
        && node.typeArguments[0]?.kind === ts.SyntaxKind.StringKeyword
        && value.kind === ts.SyntaxKind.UnknownKeyword;
      if (!proofShapeIntrospection && (value.kind === ts.SyntaxKind.UnknownKeyword
        || ts.isTypeReferenceNode(value) && ts.isIdentifier(value.typeName) && value.typeName.text === "JsonValue")) {
        report(node, "decision-bearing open Record is forbidden at a boundary");
      }
    }
    const constAssertion = ts.isAsExpression(node) && ts.isTypeReferenceNode(node.type)
      && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === "const";
    if (!ZOD_INTROSPECTION_IMPLEMENTATIONS.has(path)
      && ((ts.isAsExpression(node) && !constAssertion) || ts.isTypeAssertionExpression(node))) {
      report(node, "unchecked type assertion at a boundary");
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const call = node.expression;
      if (ts.isIdentifier(call.expression) && call.expression.text === "z" && call.name.text === "object") {
        report(node, "z.object is open; use z.strictObject");
      }
      if (["passthrough", "strip"].includes(call.name.text)) report(node, `${call.name.text} opens or silently strips a boundary`);
      if (call.name.text === "parse" && node.arguments[0] && ts.isBinaryExpression(node.arguments[0])
        && node.arguments[0].operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        && ts.isObjectLiteralExpression(node.arguments[0].right)) {
        report(node, "parse cannot default malformed boundary input to an empty object");
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return violations;
}

const BOUNDARY_SOURCE_SCOPES = [
  "src/models",
  "src/rules/commands",
  "src/rules/identity",
  "src/rules/time",
  "src/rules/validation",
  "src/rules/write-safety",
  "src/workflow-kit/validation",
  "src/backend/app/composition/runtime-composition.ts",
  "src/backend/app/config",
  ":(glob)src/backend/storage/sqlite/*-contracts.ts",
  "src/backend/transports/http/routes",
];

function readBoundarySource(path: string): string {
  return readFileSync(join(REPO_ROOT, path), "utf8");
}

function scanBoundarySources(readSource = readBoundarySource): string[] {
  return BOUNDARY_SOURCE_SCOPES.flatMap(scope => {
    const files = gitVisibleFiles([scope]).filter(path => path.endsWith(".ts") && !path.endsWith(".d.ts"));
    assert.ok(files.length > 0, `No boundary source files found for ${scope}`);
    return files.flatMap(path => boundarySourceViolations(path, readSource(path)));
  });
}

describe("strict boundary schemas", () => {
  it("keeps discovered boundary schemas recursively strict", assertDiscoveredBoundarySchemasAreStrict);

  it("keeps boundary fixture names unique", () => {
    assert.equal(new Set(BOUNDARY_SCHEMA_FIXTURES.map(({ name }) => name)).size, BOUNDARY_SCHEMA_FIXTURES.length);
  });

  for (const entry of BOUNDARY_SCHEMA_FIXTURES) for (const [index, fixture] of entry.fixtures.entries()) {
    it(`parses and checks unknown keys: ${entry.name} fixture ${index}`, () => {
      const parsed = entry.schema.parse(fixture);
      const paths = objectPaths(parsed).filter(path => {
        const text = pathText(path);
        return !entry.openFixturePaths?.some(open => text === open || text.startsWith(`${open}.`));
      });
      for (const path of paths) {
        const text = pathText(path);
        assert.equal(entry.schema.safeParse(addUnknown(parsed, path)).success, false,
          `${entry.name} accepted unknown key at ${text || "$"}`);
      }
    });
  }

  it("walks every object arm nested under arrays, unions, lazies, and wrappers", () => {
    const nested = z.lazy(() => z.strictObject({
      entries: z.array(z.union([
        z.strictObject({ kind: z.literal("left"), value: z.strictObject({ label: z.string() }) }),
        z.strictObject({ kind: z.literal("right"), value: z.strictObject({ count: z.number() }) }),
      ])).optional(),
    }));
    assert.deepEqual(strictnessViolations(nested), []);
    assert.deepEqual(strictnessViolations(z.lazy(() => z.union([
      z.strictObject({ safe: z.string() }), z.object({ unsafe: z.string() }),
    ]))), ["$<lazy>|1"]);
    const fixtures = [
      { entries: [{ kind: "left", value: { label: "x" } }] },
      { entries: [{ kind: "right", value: { count: 1 } }] },
    ];
    for (const fixture of fixtures) for (const path of objectPaths(fixture)) {
      assert.equal(nested.safeParse(addUnknown(fixture, path)).success, false);
    }
  });

  it("rejects unschematized interfaces, open schemas, any, assertions, and catch/default parsing", () => {
    const fixture = [
      "export interface DurableThing { value: any }",
      "export const Schema = z.object({ value: z.string() }).passthrough();",
      "export const value = input as DurableThing;",
      "export const parsed = Schema.parse(input ?? {});",
    ].join("\n");
    assert.equal(boundarySourceViolations("src/models/new-boundary.ts", fixture).length >= 5, true);
  });


  it("keeps relocated validation classifications exact to their reviewed files and types", () => {
    const path = "src/models/validation/new-boundary.ts";
    const source = [
      "export interface TimelineRepository { read(): unknown }",
      "export interface ContractSchemaLeaf { value: string }",
      "export type ProofShapeField = { value: string };",
      "export type ProofShape = { value: string };",
      "export interface RerunMappingView { value: string }",
      "export interface ResolvedSchemaPath { value: string }",
      "export type SchemaPathFailure = { value: string };",
      "export const inspected = raw as Record<string, unknown>;",
      "export const anything: any = inspected;",
      "export const open = z.object({ value: z.string() });",
      "export const parsed = open.parse(input ?? {});",
    ].join("\n");
    const violations = boundarySourceViolations(path, source);
    for (const name of ["TimelineRepository", "ContractSchemaLeaf", "ProofShapeField", "ProofShape",
      "RerunMappingView", "ResolvedSchemaPath", "SchemaPathFailure"]) {
      assert.ok(violations.some((violation) => violation.includes(`${path}:${name}:`)), name);
    }
    for (const rule of ["unchecked type assertion", "decision-bearing open Record", "any is forbidden",
      "z.object is open", "parse cannot default malformed boundary input"]) {
      assert.ok(violations.some((violation) => violation.includes(rule)), rule);
    }
    assert.ok(boundarySourceViolations("src/models/validation/proof-shape.ts",
      "export const dynamic = input as Record<string, JsonValue>;")
      .some((violation) => violation.includes("decision-bearing open Record")));
  });

  it("keeps current boundary sources free of unreviewed escape hatches", () => {
    assert.deepEqual(scanBoundarySources(), []);
  });

  it("discovers and rejects escape hatches planted in durable and wire boundaries", () => {
    const durable = "src/models/run/record.ts";
    const wire = "src/models/dashboard/bootstrap.ts";
    const sqlite = "src/backend/storage/sqlite/run-store-contracts.ts";
    const route = "src/backend/transports/http/routes/search-schema.ts";
    const planted = new Map([
      [durable, "const planted = RunRecordSchema.parse(input ?? {});"],
      [wire, "const planted = input as DashboardBootstrap;"],
      [sqlite, "export interface PlantedBoundary { value: string }"],
      [route, "const planted: Record<string, unknown> = {};"],
    ]);
    const violations = scanBoundarySources(path => `${readBoundarySource(path)}\n${planted.get(path) ?? ""}`);
    assert.deepEqual(violations.sort(), [
      `${sqlite}:PlantedBoundary: exported boundary interface has no schema`,
      `${route}: decision-bearing open Record is forbidden at a boundary`,
      `${wire}: unchecked type assertion at a boundary`,
      `${durable}: parse cannot default malformed boundary input to an empty object`,
    ]);
  });
});
