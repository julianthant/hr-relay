import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ASSISTANT_ATTACHMENTS_PER_SEND, ASSISTANT_START_ROWS_MAX, AssistantAcceptedTurnSchema, AssistantProposalSnapshotSchema, assistantProposalDigest, type AssistantAcceptedTurn, type AssistantInline,
  type AssistantM1ConversationView, type AssistantProposalOptions, type AssistantProposalRecord, type AssistantProposalRow, type AssistantProposalSnapshot, type AssistantReplyPart } from "../../models/dashboard/assistant.js";
import type { WorkbookActiveSelectionSchema } from "../../models/dashboard/workbook-library.js";
import { PDF_PAGE_LIMIT } from "../../models/processing/extraction/extract-pdf-pages.js";
import type { RerunValuesResponse } from "../../models/dashboard/rerun-values.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema, type ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import { parseInputRunText, toRawSubmission } from "../../models/workflow/ingress.js";
import { AssistantCommandAttributionSchema, StartCommandRequestSchema, type CommandRejectionCodeSchema, type CommandRequest, type CommandResult } from "../../rules/commands/commands.js";
import { parseCommand } from "../../rules/commands/parse-command.js";
import { FingerprintSchema, IsoInstantSchema, type Fingerprint } from "../../rules/identity/ids.js";
import type { Clock } from "../../rules/time/clock.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../rules/validation/canonical-json.js";
import { descriptorRuntimeNodes, runtimeNodeLabel, workflowDryRunSupport, type AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import { PersonLookupCanonicalInput } from "../../models/workflows/person-lookup/input.js";
import { EmergencyContactInputSchema } from "../../models/workflows/emergency-contact/input.js";
import { SchemaBoundCanonicalValueSchema } from "../../models/validation/schema-bound-value.js";
import { rejectCommandRequest } from "../runs/commands/command-refusal.js";
import type { OcrSourceService } from "../runs/commands/ocr-source-service.js";
import type { StartPlanService } from "../runs/commands/start-plan-service.js";
import type { RunRecordService } from "../runs/lifecycle/run-record-service.js";
import type { ActiveStartConflict } from "../runs/start/plan.js";
import { hasProtectedSubject } from "../runs/start/protected-input.js";
import { requireTrustRun } from "../runs/trust/run-reader.js";
import type { AssistantM1Attempt } from "../storage/sqlite/assistant-history.js";
import type { AssistantProposalRepository } from "../storage/sqlite/assistant-proposals.js";
import type { AssistantChainRepository } from "../storage/sqlite/assistant-chains.js";
import { AssistantAuthorizationError } from "./authorization.js";
import { AssistantAttachmentRefusal, attachmentPdfPageCount } from "./attachments.js";
import { AssistantToolRefusal, referenceSchema, type AssistantPlugin, type AssistantProposalDraft, type AssistantToolContext, type AssistantProposalTool } from "./plugins/plugin.js";
import { workflowWords } from "./workflow-selection.js";
import type { AssistantPluginDeps } from "./plugins/registry.js";
import { assistantFailurePart, assistantSessionPart, assistantSkippedRunLink } from "./replies.js";
import { activeProposalConflict, duplicateReason, guardsStart, proposalDuplicates, proposalSubject, type AssistantProposalGuard, type ProposalDuplicate } from "./proposal-guard.js";
import type { RunRecord } from "../../models/run/record.js";
const TYPED_YES = new Set(["yes", "yes file it", "approve", "go ahead", "do it"]);
const normalizedAnswer = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[.,!]/gu, " ").replace(/\s+/gu, " ").trim();
/** Relay's typed yes: case, spacing and `. , !` are ignored; any other wording, `yes, but…` included, is a change request. */
export function isTypedYes(text: string): boolean {
  return TYPED_YES.has(normalizedAnswer(text));
}
export const isIncludeAnyway = (text: string): boolean => normalizedAnswer(text) === "include them anyway";

/** What one planned row shows: the typed identity of its canonical input, never model text; an emergency-contact row names its attached file. */
export function plannedRowDisplay(workflowId: string, input: unknown, fileName: () => string | undefined = () => undefined): AssistantProposalRow["display"] {
  const bound = SchemaBoundCanonicalValueSchema.safeParse(input);
  if (!bound.success) return { kind: "request" };
  if (PDF_START_WORKFLOWS.has(workflowId)) {
    const name = EmergencyContactInputSchema.safeParse(bound.data.value).success ? fileName() : undefined;
    return name === undefined ? { kind: "request" } : { kind: "file", fileName: name, formType: "emergency-contact" };
  }
  if (workflowId === "person-lookup") {
    const parsed = PersonLookupCanonicalInput.safeParse(bound.data.value);
    if (!parsed.success) return { kind: "request" };
    const value = parsed.data, name = value.mode === "match" ? `${value.lastName}, ${value.firstName}` : value.name;
    if (name === undefined && !("emplId" in value)) return { kind: "request" };
    return { kind: "person", ...(name === undefined ? {} : { name }), ...("emplId" in value && value.emplId !== undefined ? { employeeId: value.emplId } : {}) };
  }
  const document = z.object({ documentNumber: z.string().min(1).max(40) }).safeParse(bound.data.value);
  if (document.success) return { kind: "document", documentNumber: document.data.documentNumber };
  const person = z.object({ emplId: z.string().min(1) }).safeParse(bound.data.value);
  return person.success ? { kind: "person", employeeId: person.data.emplId } : { kind: "request" };
}
/** The step a dry run stops before: the descriptor's first transaction, publication or delegation node. */
export function dryRunStopStep(descriptor: AnyWorkflowDescriptor): string | undefined {
  const support = workflowDryRunSupport(descriptor);
  if (support.state !== "supported") return undefined;
  const boundary = "firstTransactionNodeId" in support ? support.firstTransactionNodeId
    : "firstPublicationNodeId" in support ? support.firstPublicationNodeId : support.firstDelegationNodeId;
  const node = descriptorRuntimeNodes(descriptor).find(candidate => candidate.id === boundary);
  return node === undefined ? undefined : runtimeNodeLabel(node);
}
/** A start's effect line: a dry run names the step it stops before; a real run saves. */
const startEffect = (descriptor: AnyWorkflowDescriptor, dryRun: boolean) => {
  if (!dryRun) return guardsStart(descriptor, false) ? "Runs for real and saves." : "Reads data and saves nothing.";
  const step = dryRunStopStep(descriptor);
  return step === undefined ? "Stops before the commit." : `Stops before the commit: ${step}.`;
};

/** One row as the operator reviews it: the resolved file, person (name and EID) or document Relay bound, never model wording. */
function rowRuns(row: Pick<AssistantProposalRow, "title" | "subtitle" | "display">): AssistantInline[] {
  const { display } = row, value = (text: string): AssistantInline => ({ kind: "value", value: text });
  if (display.kind === "file") return [value(display.fileName), ...(row.subtitle === undefined ? [] : [{ kind: "plain" as const, text: ` · ${row.subtitle}` }])];
  if (display.kind === "person") {
    const name = display.name ?? row.title;
    return [value(name), ...(display.employeeId === undefined || display.employeeId === name ? [] : [{ kind: "plain" as const, text: " · EID " }, value(display.employeeId)])];
  }
  if (display.kind === "document") return [value(row.title), ...(display.documentNumber === row.title ? [] : [{ kind: "plain" as const, text: " · Document " }, value(display.documentNumber)])];
  return [value(row.title), ...(row.subtitle === undefined ? [] : [{ kind: "plain" as const, text: ` · ${row.subtitle}` }])];
}

function skippedRuns(row: Parameters<typeof rowRuns>[0], match: ProposalDuplicate, lead = "Skipped"): AssistantInline[] {
  return [...rowRuns(row), { kind: "plain", text: ` · ${lead}: ` }, assistantSkippedRunLink(match.run, duplicateReason(match))];
}

/** How a proposal reads in its reply: what will happen, one bullet per row, the reviewed run options, its effect, and the yes it waits for. */
const plain = (text: string): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
type TypedProposalDraft = AssistantProposalDraft & Readonly<{ pdfReview?: readonly string[] }>;

export function assistantProposalParts(draft: TypedProposalDraft, ask = true): AssistantReplyPart[] {
  if (draft.label === "" && draft.failure !== undefined) return [draft.failure];
  const options = draft.options === null ? [] : [plain(`Runs in a ${draft.options.browserMode === "headed" ? "visible" : "hidden"} browser, screenshots ${draft.options.captureBrowserScreenshots ? "on" : "off"}.`)];
  const count = draft.rows.length;
  const bullets = [...(draft.preview ?? draft.rows.map(rowRuns)), ...(draft.skipped ?? [])];
  return [
    { kind: "text", runs: [...(draft.dryRun ? [{ kind: "plain" as const, text: "Dry run, saves nothing. " }] : []), { kind: "bold", text: draft.label }] },
    ...(bullets.length === 0 ? [] : [{ kind: "bullets" as const, items: bullets.map(item => [...item]) }]),
    ...(draft.failure !== undefined ? [draft.failure] : count === 0 ? [plain("Every row was skipped.")] : [
      ...options,
      ...(draft.pdfReview?.map(plain) ?? []),
      plain(draft.effect),
      ...(ask ? [plain(draft.pdfReview !== undefined ? `Reply yes to start ${count === 1 ? "this run" : `all ${String(count)} runs`}.`
        : count === 1 ? "Reply yes to file it, or tell me what to change." : `Reply yes to save all ${String(count)}, or tell me which to skip or change.`)] : []),
    ]),
  ];
}

export const AssistantProposalToolOutputSchema = z.strictObject({ status: z.enum(["awaiting-yes", "blocked", "all-skipped"]), count: z.number().int().min(0).max(ASSISTANT_START_ROWS_MAX) });
export const canAnswerProposal = (draft: AssistantProposalDraft): boolean => draft.failure === undefined && draft.rows.length > 0;

export interface AssistantTypedProposalPorts {
  readonly store: Pick<AssistantProposalRepository, "issue" | "open" | "read" | "claimAnswer" | "supersede" | "claimRow" | "settleRow" | "hasRowCommand" | "needsYou">;
  readonly chainAnswerTurn?: AssistantProposalRepository["answerTurn"];
  readonly chainStore?: Pick<AssistantChainRepository, "byStep">;
  readonly descriptors: { resolve(workflowId: string): AnyWorkflowDescriptor | undefined };
  served(workflowId: string): boolean;
  readonly plans: Pick<StartPlanService, "prepare" | "plan">;
  /** The stored plan's capture instant and its planned canonical inputs, raw inputs and bound workbook references, in order. */
  plannedInputs(startPlanId: string): PlannedInputs | undefined;
  readonly runs: Pick<RunRecordService, "read">;
  readonly guard: AssistantProposalGuard;
  readonly rerunValues: (request: unknown) => RerunValuesResponse;
  readonly attachment: AssistantPluginDeps["attachment"];
  pdfBatch?(conversationId: string): ReturnType<typeof latestAssistantPdfBatch>;
  workflowChoices(): readonly Readonly<{ id: string; label: string }>[];
  pdfRoster?(descriptor: AnyWorkflowDescriptor): PdfRoster | undefined;
  /** Registers an attached PDF as an OCR source; a local write, like preparing a plan. */
  ocrSources(): Pick<OcrSourceService, "upload">;
  /** Submits one row's command; composition records the attribution with its audit. */
  submit(command: CommandRequest, attribution: z.infer<typeof AssistantCommandAttributionSchema>): Promise<CommandResult>;
  browserMode(): "headless" | "headed";
  current(): { readonly profileId: string; readonly epoch: number };
  readonly clock: Clock;
  readonly actorId: string;
}

export type PlannedInputs = Readonly<{ capturedAt: string; runs: readonly Readonly<{ input: unknown; rawInput: unknown; workbookReferences?: unknown }>[] }>;

function refuse(code: "ASSISTANT_PROPOSAL_REFUSED" | "ASSISTANT_PROPOSAL_CHANGED" | "ASSISTANT_READ_STALE" = "ASSISTANT_PROPOSAL_REFUSED"): never { throw new AssistantToolRefusal(code); }
const same = (left: unknown, right: unknown) => canonicalJsonStringify(JsonValueSchema.parse(left)) === canonicalJsonStringify(JsonValueSchema.parse(right));
/** Digest of what one fresh plan binds (descriptor, config, schemas, rerun source, inputs and workbook references) with the plan's own capture instant
 * (an OCR roster's `readAt`, for one) masked, so unchanged sources planned again later give the same digest and any changed one does not. */
function reviewedBinding(planned: Readonly<{ fingerprints: Record<string, string>; rerun?: unknown }>, stored: PlannedInputs) {
  const { inputFingerprint: _input, ...fingerprints } = planned.fingerprints;
  const stable = (value: unknown): unknown => value === stored.capturedAt ? "captured-at" : Array.isArray(value) ? value.map(stable)
    : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stable(item)])) : value;
  const runs = stored.runs.map(run => ({ input: run.input, rawInput: run.rawInput, workbookReferences: run.workbookReferences ?? null }));
  return FingerprintSchema.parse(createHash("sha256").update(canonicalJsonStringify(JsonValueSchema.parse(stable({ fingerprints, rerun: planned.rerun ?? null, runs })))).digest("hex"));
}
/** The operator's reason for each canonical command rejection: a fixed catalog sentence per category, never the kernel's own message. */
const ROW_REJECTION: Readonly<Record<z.infer<typeof CommandRejectionCodeSchema>, ErrorCatalogCode>> = {
  OCR_REVIEW_REFUSED: "OCR_REVIEW_REFUSED", RUN_CONTINUATION_REFUSED: "RUN_CONTINUATION_REFUSED", WORKER_PAUSE_SETTLING: "WORKER_PAUSE_SETTLING",
  RUN_START_RESTART_REQUIRED: "RUN_START_RESTART_REQUIRED", SAMPLE_RUN_REFUSED: "SAMPLE_RUN_REFUSED",
  RUN_START_PLAN_EXPIRED: "RUN_START_PLAN_EXPIRED", RUN_START_READINESS_BLOCKED: "RUN_START_READINESS_BLOCKED", RUN_START_READINESS_UNAVAILABLE: "RUN_START_READINESS_UNAVAILABLE",
  RUN_START_READINESS_CHANGED: "RUN_START_READINESS_CHANGED", PREFLIGHT_EVIDENCE_EXPIRED: "PREFLIGHT_EVIDENCE_EXPIRED", PREFLIGHT_TIMEOUT: "PREFLIGHT_TIMEOUT",
  "invalid-state": "ASSISTANT_ROW_INVALID_STATE", "target-not-found": "ASSISTANT_ROW_TARGET_GONE", "target-deleted": "ASSISTANT_ROW_TARGET_GONE",
  "policy-refused": "ASSISTANT_ROW_POLICY_REFUSED", "capability-unavailable": "ASSISTANT_ROW_UNAVAILABLE",
  "replan-required": "ASSISTANT_PROPOSAL_CHANGED", "schema-mismatch": "ASSISTANT_PROPOSAL_CHANGED", "patch-fingerprint-mismatch": "ASSISTANT_PROPOSAL_CHANGED",
  "envelope-fingerprint-mismatch": "ASSISTANT_PROPOSAL_CHANGED", "command-divergent": "ASSISTANT_PROPOSAL_CHANGED", "write-id-reused": "ASSISTANT_PROPOSAL_CHANGED",
  "authority-unavailable": "ASSISTANT_ROW_STORAGE_UNAVAILABLE",
  "directory-integrity": "ASSISTANT_ROW_STORAGE_UNAVAILABLE", "lock-unavailable": "ASSISTANT_ROW_STORAGE_UNAVAILABLE",
  // Edit, workbook and bulk-child categories; a row's own start or run command does not produce them.
  "not-editable": "ASSISTANT_PROPOSAL_REFUSED", "invalid-value": "ASSISTANT_PROPOSAL_REFUSED", "cross-field-invalid": "ASSISTANT_PROPOSAL_REFUSED",
  "document-too-large": "ASSISTANT_PROPOSAL_REFUSED", "active-version-blockers": "ASSISTANT_PROPOSAL_REFUSED", "bulk-child-errored": "ASSISTANT_PROPOSAL_REFUSED",
};
/** Workflows whose one input is an attached PDF of a fixed OCR form. */
const PDF_START_WORKFLOWS = new Set(["emergency-contact"]);
type OnbaseFiling = z.infer<typeof EmergencyContactInputSchema.shape.onbaseFiling>;
type PdfRoster = Readonly<{ references: readonly z.infer<typeof WorkbookActiveSelectionSchema>[]; names: readonly string[] }>;
type PdfReview = Readonly<{ onbaseFiling: OnbaseFiling; excluded: readonly (readonly AssistantInline[])[] }>;
const pageLabel = (pages: number) => `${String(pages)} ${pages === 1 ? "page" : "pages"}`;
const workflowQuestion = "Which workflow should I use for these PDFs?";
const onbaseQuestion = "Should I file to OnBase or skip OnBase?";

export function latestAssistantPdfBatch(messages: AssistantM1ConversationView["messages"]) {
  const end = messages.at(-1);
  if (end?.role !== "operator" || end.kind !== "turn" || end.delivery !== "sending") return undefined;
  const start = messages.findLastIndex(message => message.role === "operator" && (message.attachments.length > 0
    || (message.payload.recording.kind === "accepted-turn" && message.payload.recording.acceptedTurn.proposalAnswer !== null)));
  const attached = messages[start]?.attachments;
  if (attached === undefined || !attached.some(file => /\.pdf$/iu.test(file.name))) return undefined;
  const operatorText = end.payload.parts.flatMap(part => part.kind === "text" ? part.runs.flatMap(run => run.kind === "plain" ? [run.text] : []) : []).join("\n");
  return { attachments: attached.map(file => file.id), operatorText };
}

const workflowRequest = /^(?:(?<decline>do not |don't ))?(?:file (?:these(?: (?:pdfs|forms|documents))? |this |them )?as|use|start|run) (?:the )?/u;
const onbaseRequest = /^(?:(?<skip>skip|(?:do not|don't) file(?: to)?|(?:no|without)(?=\s+on\s*base$))(?:\s+(?<skippedTarget>on\s*base|it))?|file(?: to)?\s+(?<filedTarget>on\s*base|it))$/u;
const filingMention = /\b(?:file|filing|on\s*base|skip|don't|not)\b/u;
const correctionPrefix = /^(?:(?:actually|instead|correction)(?:[,:]?\s+|(?=[.!;]*$))|no(?:[,:]\s*|(?=[.!;]*$)))/u;

function pdfStartChoices(text: string, workflows: ReturnType<AssistantTypedProposalPorts["workflowChoices"]>) {
  let workflowId: string | undefined, onbaseFiling: OnbaseFiling | "unresolved" | undefined;
  for (const statement of text.normalize("NFKC").replaceAll("’", "'").toLowerCase().split(/(?<=[.!?;])|\n/u)) {
    if (statement.trimEnd().endsWith("?")) {
      if (onbaseFiling !== undefined) onbaseFiling = "unresolved";
      continue;
    }
    const clauses = statement.split(/(?:,?\s+but\s+|,\s*)(?=(?:actually|instead|correction|no)\b)|\s+and\s+(?=(?:please\s+)?(?:file|skip|do not|don't|use|start|run|without)\b)/u);
    for (const clause of clauses) {
      const trimmed = clause.trim();
      if (/^[.!;]*$/u.test(trimmed)) continue;
      const correction = correctionPrefix.exec(trimmed);
      const directive = trimmed.slice(correction?.[0].length ?? 0).replace(/^please\s+/u, "")
        .replace(/[.!;]+$/u, "").replace(/\s+(?:instead|please)$/u, "");
      const filing = onbaseRequest.exec(directive)?.groups;
      if (filing !== undefined) {
        const target = filing.filedTarget ?? filing.skippedTarget;
        if (onbaseFiling !== undefined) onbaseFiling = "unresolved";
        else if (target?.startsWith("on")) onbaseFiling = filing.skip === undefined ? "file" : "skip";
        continue;
      }
      const request = workflowRequest.exec(directive);
      const declined = /^(?:no|not)\s+/u.exec(directive);
      const name = workflowWords(directive.slice(request?.[0].length ?? declined?.[0].length ?? 0)).replace(/ workflow$/u, "");
      const picked = workflows.find(({ id, label }) => name === workflowWords(id) || name === workflowWords(label));
      if (onbaseFiling !== undefined && (picked === undefined || filingMention.test(trimmed))) onbaseFiling = "unresolved";
      if (picked !== undefined) {
        if (request?.groups?.decline === undefined && declined === null) workflowId = picked.id;
        else if (workflowId === picked.id) workflowId = undefined;
      } else if (correction !== null || request !== null) workflowId = undefined;
    }
  }
  return { workflowId, onbaseFiling };
}

type StartOptions = Omit<AssistantProposalOptions, "priority"> & Partial<Pick<AssistantProposalOptions, "priority">>;
type Rerun = Readonly<{ source: JsonValue; steps: readonly string[] }>;
type StartEntry = Readonly<{ submission: JsonValue; fileName?: string; subtitle?: string; attachmentId?: string; rerun?: Rerun; sourceRun?: RunRecord }>;
const duplicateReview = ({ run, status }: ProposalDuplicate) => ({ runId: run.envelope.runId, status });
type DuplicateReview = ReturnType<typeof duplicateReview>;
const unreviewedDuplicate = (matches: readonly ProposalDuplicate[], admitted: readonly DuplicateReview[]) => matches.find(({ run, status }) =>
  !admitted.some(review => review.runId === run.envelope.runId && review.status === status));
const startBinding = (reviewed: Fingerprint, duplicates: readonly DuplicateReview[]) => duplicates.length === 0 ? reviewed : FingerprintSchema.parse(createHash("sha256")
  .update(canonicalJsonStringify(["include-duplicates", reviewed, duplicates.toSorted((a, b) => a.runId.localeCompare(b.runId))])).digest("hex"));
class ActiveStartRefusal extends AssistantToolRefusal {
  constructor(readonly conflict: ActiveStartConflict) { super("ASSISTANT_PROPOSAL_REFUSED"); }
}

/** Typed-yes proposals: tools that record what the operator will review, and the one owner that runs a reviewed proposal's rows after its typed yes. */
export function createAssistantTypedProposals(ports: AssistantTypedProposalPorts) {
  const active = new Map<string, Readonly<{ command: CommandRequest; check: () => void }>>();
  const activeSubjects = new Set<string>();
  const now = () => ports.clock.now().toISOString();

  function startable(workflowId: string, dryRun: boolean) {
    const descriptor = ports.descriptors.resolve(workflowId);
    if (!descriptor || !ports.served(descriptor.id) || descriptor.surfaces.inputRun?.assistantOnly || (dryRun && workflowDryRunSupport(descriptor).state !== "supported")) refuse();
    return descriptor;
  }
  /** One row's own plan with the reviewed options; refuses anything beyond exactly that row. */
  async function planOne(descriptor: AnyWorkflowDescriptor, submission: JsonValue, dryRun: boolean, options: StartOptions, signal: AbortSignal, rerun?: Rerun,
    roster?: PdfRoster) {
    const request = { workflowId: descriptor.id, submissions: [submission], dryRun, browserMode: options.browserMode, captureBrowserScreenshots: options.captureBrowserScreenshots,
      ...(roster === undefined ? {} : { workbookReferences: roster.references }),
      ...(rerun === undefined ? {} : { rerunSource: rerun.source, selectedStepKeys: [...rerun.steps] }) };
    if (!guardsStart(descriptor, dryRun)) await ports.plans.prepare?.(request, signal);
    let conflict: ActiveStartConflict | undefined;
    const planned = ports.plans.plan(request, blocker => { conflict = blocker; });
    if (conflict !== undefined && planned.refused.some(item => item.code === "active-run-exists")) throw new ActiveStartRefusal(conflict);
    const [row] = planned.planned, inputs = ports.plannedInputs(planned.startPlanId), [stored] = inputs?.runs ?? [];
    if (inputs === undefined || row === undefined || stored === undefined || planned.workflowId !== descriptor.id || planned.dryRun !== dryRun || planned.planned.length !== 1 || inputs.runs.length !== 1
      || planned.refused.length > 0 || planned.omittedSteps !== undefined || (rerun === undefined) !== (planned.rerun === undefined)
      || planned.browserMode !== options.browserMode || planned.captureBrowserScreenshots !== options.captureBrowserScreenshots
      || (options.priority !== undefined && planned.priority !== options.priority) || (rerun === undefined && !same(stored.rawInput, submission))) refuse();
    return { planned, row, input: stored.input, reviewed: reviewedBinding(planned, inputs) };
  }
  function reusableRun(runId: string, workflowId: string) {
    const run = requireTrustRun(ports.runs, runId), descriptor = ports.descriptors.resolve(run.envelope.workflow);
    if (run.envelope.workflow !== workflowId || !ports.served(workflowId) || hasProtectedSubject(run.input.parsed.protectedBindings) || descriptor === undefined
      || descriptor.version !== run.envelope.descriptorVersion || descriptor.contractFingerprint !== run.envelope.contractFingerprint) refuse();
    return run;
  }
  async function pdfEntry(attachmentId: string, context: AssistantToolContext) {
    const record = ports.attachment(context.conversationId, attachmentId);
    if (record === undefined) throw new AssistantToolRefusal("ASSISTANT_ATTACHMENT_UNAVAILABLE");
    if (record.mediaType !== "application/pdf") throw new AssistantToolRefusal("ASSISTANT_ATTACHMENT_UNSUPPORTED");
    context.assertCurrent();
    const source = await ports.ocrSources().upload({ actorId: ports.actorId, fileName: record.name, mediaType: record.mediaType, bytes: record.bytes });
    context.assertCurrent();
    return { submission: JsonValueSchema.parse({ document: source.artifact, fileName: record.name, readingId: randomUUID(), roster: null, reading: { kind: "subscription" } }),
      fileName: record.name, attachmentId };
  }
  async function entrySubmissions(descriptor: AnyWorkflowDescriptor, entries: readonly string[], context: AssistantToolContext): Promise<readonly StartEntry[]> {
    if (PDF_START_WORKFLOWS.has(descriptor.id)) {
      const attachmentIds = entries.map(entry => context.references.resolve(entry, ["A"]).target);
      if (new Set(attachmentIds).size !== attachmentIds.length) refuse();
      const files: Awaited<ReturnType<typeof pdfEntry>>[] = [];
      for (const id of attachmentIds) files.push(await pdfEntry(id, context));
      return files;
    }
    const parser = descriptor.surfaces.inputRun?.parser;
    return entries.map(entry => {
      if (/^\s*\[\[R/u.test(entry)) {
        const reference = context.references.resolve(entry, ["R"]), run = reusableRun(reference.target, descriptor.id);
        if (reference.version !== undefined && reference.version !== run.version) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
        return { submission: JsonValueSchema.parse(run.input.raw) };
      }
      const [parsed, ...rest] = parser === undefined ? [] : parseInputRunText(parser, context.references.expandArgument(entry, ["E", "P", "X"]));
      if (parsed === undefined || rest.length > 0) refuse();
      return { submission: JsonValueSchema.parse(toRawSubmission(parsed)) };
    });
  }
  /** The source run's own retained input and all of its steps, as the Rerun dialog reruns it. */
  function rerunSource(run: ReturnType<typeof requireTrustRun>) {
    const values = ports.rerunValues({ runId: run.envelope.runId, expectedVersion: run.version });
    if (values.state !== "available") refuse();
    const { snapshot } = values, input = snapshot.sourceInput, steps = snapshot.steps.map(step => step.key);
    if (input.state !== "available") refuse();
    return { workflowId: snapshot.source.workflow, submission: JsonValueSchema.parse(input.value),
      rerun: { source: JsonValueSchema.parse({ runId: snapshot.source.runId, expectedVersion: snapshot.source.version, intent: "rerun", selectedStepKeys: steps, copiedFrom: [] }), steps } };
  }
  function referencedRun(value: string, context: AssistantToolContext) {
    const reference = context.references.resolve(value, ["R"]), run = requireTrustRun(ports.runs, reference.target);
    if (reference.version !== undefined && reference.version !== run.version) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
    return run;
  }
  const label = (workflowId: string) => ports.descriptors.resolve(workflowId)?.label ?? workflowId;

  function entryDisplay(descriptor: AnyWorkflowDescriptor, entry: StartEntry, subject: string): Pick<AssistantProposalRow, "title" | "display" | "subtitle"> {
    const canonical = entry.sourceRun?.input.parsed;
    if (canonical !== undefined) return { title: entry.sourceRun?.displayName ?? subject, display: plannedRowDisplay(descriptor.id, canonical) };
    if (entry.fileName !== undefined) return { title: entry.fileName, ...(entry.subtitle === undefined ? {} : { subtitle: entry.subtitle }),
      display: { kind: "file", fileName: entry.fileName, formType: "emergency-contact" } };
    return { title: subject, display: descriptor.inputSubject === "eid" ? { kind: "person", employeeId: subject }
      : descriptor.inputSubject === "document" ? { kind: "document", documentNumber: subject } : { kind: "request" } };
  }

  async function prepareStart(descriptor: AnyWorkflowDescriptor, dryRun: boolean, title: string, sources: readonly StartEntry[], signal: AbortSignal,
    check: () => void, admitted = new Map<string, readonly ProposalDuplicate[]>(), pdf?: PdfReview & Readonly<{ roster: PdfRoster }>): Promise<TypedProposalDraft> {
    check();
    const guarded = guardsStart(descriptor, dryRun);
    const entries = sources.map(entry => ({ entry, subject: guarded ? proposalSubject(descriptor, entry.sourceRun?.input.parsed.value ?? entry.submission) : undefined }));
    const subjects = new Set(entries.flatMap(({ subject }) => subject === undefined ? [] : [subject]));
    const readDuplicates = () => guarded ? proposalDuplicates(ports.guard, descriptor, subjects) : new Map<string, ProposalDuplicate[]>();
    const duplicates = readDuplicates();
    const skipped: AssistantInline[][] = [], skippedMatches = new Map<string, readonly ProposalDuplicate[]>();
    const pending: typeof entries = [], preview: AssistantInline[][] = [];
    const unadmittedMatch = (subject: string, matches: readonly ProposalDuplicate[]) =>
      unreviewedDuplicate(matches, admitted.get(subject)?.map(duplicateReview) ?? []);
    const skip = (entry: StartEntry, subject: string, earlier: ProposalDuplicate, matches: readonly ProposalDuplicate[]) => {
      skipped.push(skippedRuns(entryDisplay(descriptor, entry, subject), earlier));
      skippedMatches.set(subject, matches);
    };
    for (const { entry, subject } of entries) {
      if (subject === undefined) {
        pending.push({ entry, subject });
        continue;
      }
      const matches = duplicates.get(subject) ?? [];
      const fresh = unadmittedMatch(subject, matches);
      if (fresh === undefined) {
        pending.push({ entry, subject });
        preview.push(rowRuns(entryDisplay(descriptor, entry, subject)));
      } else skip(entry, subject, fresh, matches);
    }
    const draft = () => {
      const excluded = [...skipped, ...(pdf?.excluded ?? [])];
      return { label: title, dryRun, effect: startEffect(descriptor, dryRun),
        ...(pdf === undefined ? {} : { pdfReview: [`Roster · ${pdf.roster.names.join(", ")}`, pdf.onbaseFiling === "file" ? "File to OnBase." : "Skip OnBase filing."] }),
        ...(excluded.length === 0 ? {} : { skipped: excluded }),
        ...(skipped.length === 0 ? {} : { include: async (nextSignal: AbortSignal, nextCheck: () => void) => {
          nextCheck();
          const next = pdf === undefined ? undefined : ports.pdfRoster?.(descriptor);
          if (pdf !== undefined && next === undefined) return rosterMissing(dryRun);
          return prepareStart(descriptor, dryRun, title, sources, nextSignal, nextCheck, new Map([...admitted, ...skippedMatches]),
            pdf === undefined || next === undefined ? undefined : { ...pdf, roster: next });
        } }) };
    };
    if (pending.length === 0) return { ...draft(), options: null, rows: [] };
    const failure = guarded ? await ports.guard.preflight(descriptor, signal) : undefined;
    check();
    if (pdf !== undefined && !same(pdf.roster, ports.pdfRoster?.(descriptor) ?? null)) return rosterMissing(dryRun);
    if (failure !== undefined) return { ...draft(), options: null, rows: [], preview, failure: assistantFailurePart(failure.code, failure.text) };
    const options = { browserMode: ports.browserMode(), captureBrowserScreenshots: true };
    const plannedEntries: { entry: StartEntry; subject: string | undefined; plan: Awaited<ReturnType<typeof planOne>> }[] = [];
    for (const { entry, subject } of pending) {
      check();
      try {
        const plan = await planOne(descriptor, entry.submission, dryRun, options, signal, entry.rerun, pdf?.roster);
        plannedEntries.push({ entry, subject, plan });
      } catch (error) {
        if (!(error instanceof ActiveStartRefusal) || subject === undefined) throw error;
        check();
        const earlier = activeProposalConflict(ports.guard, descriptor, subject, error.conflict);
        if (earlier === undefined) throw error;
        skip(entry, subject, earlier, [...(duplicates.get(subject) ?? []), earlier]);
      }
    }
    check();
    if (pdf !== undefined && !same(pdf.roster, ports.pdfRoster?.(descriptor) ?? null)) return rosterMissing(dryRun);
    if (plannedEntries.length === 0) return { ...draft(), options: null, rows: [] };
    // Verified receipts can arrive while preflight or planning is in progress.
    const currentDuplicates = readDuplicates();
    const rows: AssistantProposalDraft["rows"][number][] = [], priorities = new Set<AssistantProposalOptions["priority"]>();
    for (const { entry, subject, plan: { planned, row, input, reviewed } } of plannedEntries) {
      const matches = subject === undefined ? [] : currentDuplicates.get(subject) ?? [];
      if (subject !== undefined) {
        const earlier = unadmittedMatch(subject, matches);
        if (earlier !== undefined) {
          skip(entry, subject, earlier, matches);
          continue;
        }
      }
      const admittedDuplicates = matches.map(duplicateReview);
      const binding = startBinding(reviewed, admittedDuplicates);
      const reviewFields = subject === undefined ? {} : { admittedDuplicates };
      priorities.add(planned.priority);
      const subtitle = entry.subtitle ?? row.subtitle;
      rows.push({ title: entry.sourceRun?.displayName ?? row.title, ...(subtitle === undefined ? {} : { subtitle }),
        display: plannedRowDisplay(descriptor.id, input, () => entry.fileName),
        operation: entry.sourceRun === undefined || entry.rerun === undefined ? { kind: "workflow-start", workflowId: descriptor.id, submission: entry.submission, reviewed: binding,
          ...(entry.attachmentId === undefined ? {} : { attachmentId: entry.attachmentId }), ...reviewFields }
          : { kind: "rerun", runId: entry.sourceRun.envelope.runId, expectedVersion: entry.sourceRun.version, selectedStepKeys: [...entry.rerun.steps], reviewed: binding, ...reviewFields } });
    }
    if (rows.length === 0) return { ...draft(), options: null, rows };
    const [priority] = priorities;
    if (priority === undefined || priorities.size !== 1) refuse();
    return { ...draft(), options: { ...options, priority }, rows };
  }

  const workbookBlocked = (descriptor: AnyWorkflowDescriptor, dryRun: boolean, title: string): AssistantProposalDraft | undefined =>
    descriptor.workbookReference === undefined ? undefined : { label: title, dryRun, options: null, rows: [], effect: startEffect(descriptor, dryRun),
      failure: assistantFailurePart("ASSISTANT_PROPOSAL_REFUSED", "Choose the reference spreadsheet in Run.") };

  const prompt = (text: string, dryRun: boolean): AssistantProposalDraft => ({
    label: "", dryRun, options: null, rows: [], effect: "", failure: plain(text),
  });
  const rosterMissing = (dryRun: boolean) => prompt("Choose a current reference spreadsheet in Start run.", dryRun);

  async function preparePdfStart(descriptor: AnyWorkflowDescriptor, title: string, entries: readonly string[], dryRun: boolean, context: AssistantToolContext,
    attachments: readonly string[], onbaseFiling: OnbaseFiling | undefined): Promise<TypedProposalDraft> {
    const ids = new Set(entries.map(entry => context.references.resolve(entry, ["A"]).target));
    if (entries.length !== attachments.length || ids.size !== attachments.length || attachments.length > ASSISTANT_ATTACHMENTS_PER_SEND || attachments.some(id => !ids.has(id))) refuse();
    const files = attachments.map(id => {
      const file = ports.attachment(context.conversationId, id);
      if (file === undefined) throw new AssistantToolRefusal("ASSISTANT_ATTACHMENT_UNAVAILABLE");
      return file;
    });
    if (files.some(file => file.mediaType !== "application/pdf")) return prompt("Emergency Contact accepts PDF attachments only.", dryRun);
    if (onbaseFiling === undefined) return prompt(onbaseQuestion, dryRun);
    const roster = ports.pdfRoster?.(descriptor);
    if (roster === undefined) return rosterMissing(dryRun);

    const excluded: AssistantInline[][] = [], sources: StartEntry[] = [];
    const admitted: { file: (typeof files)[number]; count: number }[] = [];
    for (const file of files) {
      context.assertCurrent();
      let count: number;
      try { count = await attachmentPdfPageCount(file.bytes); }
      catch (error) {
        if (!(error instanceof AssistantAttachmentRefusal)) throw error;
        return prompt(`${file.name} could not be read as a PDF.`, dryRun);
      }
      context.assertCurrent();
      if (count > PDF_PAGE_LIMIT) excluded.push([{ kind: "value", value: file.name },
        { kind: "plain", text: ` · ${pageLabel(count)} · Over the ${String(PDF_PAGE_LIMIT)}-page limit. Split it and send again.` }]);
      else admitted.push({ file, count });
    }
    for (const { file, count } of admitted) {
      context.assertCurrent();
      const source = await ports.ocrSources().upload({ actorId: ports.actorId, fileName: file.name, mediaType: file.mediaType, bytes: file.bytes });
      context.assertCurrent();
      sources.push({ submission: JsonValueSchema.parse({ document: source.artifact, fileName: file.name, readingId: randomUUID(),
        roster: null, reading: { kind: "subscription" }, onbaseFiling }), fileName: file.name, attachmentId: file.id, subtitle: pageLabel(count) });
    }
    return prepareStart(descriptor, dryRun, title, sources, context.signal, () => context.assertCurrent(), undefined, { roster, onbaseFiling, excluded });
  }

  const startParameters = z.strictObject({ workflow: z.string().min(1).max(80), entries: z.array(z.string().min(1).max(400)).min(1).max(ASSISTANT_START_ROWS_MAX), dryRun: z.boolean() });
  const rerunParameters = z.strictObject({ run: referenceSchema("R"), dryRun: z.boolean() });
  const runActionParameters = z.strictObject({ run: referenceSchema("R"), action: z.enum(["pause", "resume", "cancel"]) });
  const tool = (name: string, tier: "write-local" | "leaves-machine", description: string, parameters: z.ZodType, prepare: AssistantProposalTool["prepare"]): AssistantProposalTool =>
    ({ kind: "proposal", tier, name, description, parameters, output: AssistantProposalToolOutputSchema, privacy: [], prepare });
  const ask = " Relay shows the operator what it will do; it runs only after the operator replies yes. Say what you proposed and stop.";

  const plugin: AssistantPlugin = { domain: "proposals", tools: [
    tool("propose_workflow_start", "leaves-machine", "Propose one served workflow for 1 to 20 entries. Each entry is an input line (see describe_workflow), a run reference to reuse, or a PDF reference for Emergency Contact. For a PDF batch, use every exact attachment reference. Ask for the workflow and OnBase choice when missing. Set dryRun only if requested." + ask,
    startParameters, async (value, context) => {
      const { workflow, entries, dryRun } = startParameters.parse(value);
      const batch = ports.pdfBatch?.(context.conversationId);
      const choices = batch === undefined ? undefined : pdfStartChoices(batch.operatorText, ports.workflowChoices());
      if (choices?.onbaseFiling === "unresolved") return prompt(onbaseQuestion, dryRun);
      const selected = batch === undefined ? context.selectWorkflow?.(workflow) ?? workflow : workflow;
      const descriptor = startable(selected, dryRun), title = `Start ${descriptor.label}`;
      if (choices !== undefined && choices.workflowId !== descriptor.id) return prompt(workflowQuestion, dryRun);
      if (PDF_START_WORKFLOWS.has(descriptor.id) && ports.pdfBatch !== undefined) {
        if (batch === undefined) return prompt("Attach the PDFs to start Emergency Contact.", dryRun);
        return preparePdfStart(descriptor, title, entries, dryRun, context, batch.attachments, choices?.onbaseFiling);
      }
      const blocked = workbookBlocked(descriptor, dryRun, title);
      if (blocked !== undefined) return blocked;
      const sources = await entrySubmissions(descriptor, entries, context);
      if (new Set(sources.map(entry => canonicalJsonStringify(entry.submission))).size !== sources.length) refuse();
      return prepareStart(descriptor, dryRun, title, sources, context.signal, () => context.assertCurrent());
    }),
    tool("propose_rerun", "leaves-machine", "Propose rerunning one run with its own input and all of its steps. Value changes stay in the Rerun dialog. dryRun is true only when the operator asked for a dry run." + ask,
      rerunParameters, async (value, context) => {
        const { run: reference, dryRun } = rerunParameters.parse(value), run = referencedRun(reference, context), source = rerunSource(run), descriptor = startable(source.workflowId, dryRun);
        const title = `Rerun ${descriptor.label}`;
        return workbookBlocked(descriptor, dryRun, title) ?? prepareStart(descriptor, dryRun, title, [{ ...source, sourceRun: run }], context.signal, () => context.assertCurrent());
      }),
    tool("propose_run_action", "write-local", "Propose pausing, resuming or cancelling one run in the queue. The existing run command decides whether the action is allowed." + ask,
      runActionParameters, (value, context) => {
        const input = runActionParameters.parse(value), run = referencedRun(input.run, context);
        if (hasProtectedSubject(run.input.parsed.protectedBindings)) refuse();
        const verb = input.action === "pause" ? "Pause" : input.action === "resume" ? "Resume" : "Cancel", workflow = label(run.envelope.workflow);
        return Promise.resolve({ label: `${verb} ${workflow}`, dryRun: false, options: null, effect: "Changes only this run in the queue.", rows: [{ title: run.displayName ?? workflow, display: plannedRowDisplay(run.envelope.workflow, run.input.parsed),
          operation: { kind: "run-action", runId: run.envelope.runId, expectedVersion: run.version, action: input.action } }] });
      }),
  ] };

  type SkippedStart = Readonly<{ match: ProposalDuplicate; entry: StartEntry; subject: string; matches: readonly ProposalDuplicate[] }>;
  class DuplicateRow extends Error {
    constructor(readonly skipped: SkippedStart) { super("assistant-proposal-duplicate"); }
  }

  /** The command a reviewed row issues now: the fresh plan and any explicit duplicate override must still match. */
  async function rowCommand(snapshot: Pick<AssistantProposalSnapshot, "dryRun" | "options">, row: AssistantProposalRow, signal: AbortSignal) {
    const identity = { commandId: randomUUID(), requestedAt: now(), requestedBy: ports.actorId, source: "assistant" as const };
    const { operation } = row;
    if (operation.kind === "run-action") {
      const run = requireTrustRun(ports.runs, operation.runId);
      if (hasProtectedSubject(run.input.parsed.protectedBindings)) refuse();
      if (run.version !== operation.expectedVersion) refuse("ASSISTANT_READ_STALE");
      return { command: parseCommand({ ...identity, family: "run", type: operation.action, target: { runId: operation.runId, expectedVersion: operation.expectedVersion } }) };
    }
    if (snapshot.options === null) refuse();
    let descriptor: AnyWorkflowDescriptor, entry: StartEntry;
    if (operation.kind === "workflow-start") {
      descriptor = startable(operation.workflowId, snapshot.dryRun);
      entry = { submission: operation.submission, ...(operation.attachmentId === undefined ? {} : { attachmentId: operation.attachmentId }),
        ...(row.display.kind === "file" ? { fileName: row.display.fileName,
        ...(row.subtitle === undefined ? {} : { subtitle: row.subtitle }) } : {}) };
    }
    else {
      const run = requireTrustRun(ports.runs, operation.runId);
      if (run.version !== operation.expectedVersion) refuse("ASSISTANT_READ_STALE");
      const source = rerunSource(run);
      if (!same(source.rerun.steps, operation.selectedStepKeys)) refuse("ASSISTANT_PROPOSAL_CHANGED");
      descriptor = startable(source.workflowId, snapshot.dryRun);
      entry = { ...source, sourceRun: run };
    }
    const roster = operation.kind === "workflow-start" && PDF_START_WORKFLOWS.has(descriptor.id) ? ports.pdfRoster?.(descriptor) : undefined;
    if (descriptor.workbookReference !== undefined && roster === undefined) refuse("ASSISTANT_PROPOSAL_CHANGED");
    const guarded = guardsStart(descriptor, snapshot.dryRun);
    const subject = guarded ? proposalSubject(descriptor, entry.sourceRun?.input.parsed.value ?? entry.submission) : undefined;
    try {
      const fresh = await planOne(descriptor, entry.submission, snapshot.dryRun, snapshot.options, signal, entry.rerun, roster);
      const { planned } = fresh;
      const validate = (applying?: true) => {
        if (roster !== undefined && !same(roster, ports.pdfRoster?.(descriptor) ?? null)) refuse("ASSISTANT_PROPOSAL_CHANGED");
        const current = subject === undefined ? [] : proposalDuplicates(ports.guard, descriptor, new Set([subject]),
          applying ? { commandId: identity.commandId, startPlanId: planned.startPlanId } : undefined).get(subject) ?? [];
        const binding = startBinding(fresh.reviewed, current.map(duplicateReview));
        if (binding === operation.reviewed) return;
        // An older snapshot can prove it had no override when its reviewed plan matches the fresh plan.
        const admitted = operation.admittedDuplicates ?? (fresh.reviewed === operation.reviewed ? [] : undefined);
        const duplicate = admitted === undefined ? undefined : unreviewedDuplicate(current, admitted);
        if (subject !== undefined && duplicate !== undefined)
          throw new DuplicateRow({ match: duplicate, entry, subject, matches: current });
        refuse("ASSISTANT_PROPOSAL_CHANGED");
      };
      return { check: validate, subjectKey: subject === undefined ? undefined : canonicalJsonStringify([descriptor.id, subject]),
        command: StartCommandRequestSchema.parse({ ...identity, family: "start", type: "start-run",
        target: { workflowId: planned.workflowId, startPlanId: planned.startPlanId, expectedVersion: planned.expectedVersion }, payload: planned.fingerprints }) };
    } catch (error) {
      if (error instanceof ActiveStartRefusal && subject !== undefined) {
        const duplicate = activeProposalConflict(ports.guard, descriptor, subject, error.conflict);
        if (duplicate !== undefined) throw new DuplicateRow({ match: duplicate, entry, subject, matches: [duplicate] });
      }
      throw error;
    }
  }
  const attribution = (turn: AssistantAcceptedTurn, snapshot: AssistantProposalSnapshot, row: AssistantProposalRow) => AssistantCommandAttributionSchema.parse({ kind: "assistant",
    requestedBy: ports.actorId, profileId: turn.profileId, conversationId: turn.conversationId, acceptedMessageId: turn.messageId,
    binding: { kind: "proposal", proposalId: snapshot.id, rowId: row.id } });
  const refusalCode = (error: unknown) => ErrorCatalogCodeSchema.safeParse(error instanceof AssistantToolRefusal || error instanceof AssistantAuthorizationError ? error.code : undefined).data
    ?? "ASSISTANT_PROPOSAL_REFUSED";

  /** After a row is claimed, only a typed command result can prove its outcome. */
  async function runRow(turn: AssistantAcceptedTurn, snapshot: AssistantProposalSnapshot, row: AssistantProposalRow, check: () => void, signal: AbortSignal,
    options: Pick<AssistantProposalSnapshot, "dryRun" | "options"> = snapshot) {
    let command: CommandRequest;
    let subjectKey: string | undefined;
    let checkDuplicates: ((applying?: true) => void) | undefined;
    try {
      check();
      const current = await rowCommand(options, row, signal);
      ({ command, check: checkDuplicates, subjectKey } = current);
      check();
      checkDuplicates?.();
      if (subjectKey !== undefined && activeSubjects.has(subjectKey)) refuse();
    } catch (error) {
      ports.store.settleRow(snapshot.id, row.id, { state: "refused", code: refusalCode(error), commandId: null });
      return error instanceof DuplicateRow ? error.skipped : undefined;
    }
    const { commandId } = command;
    let duplicate: SkippedStart | undefined;
    let result: CommandResult;
    try {
      if (!ports.store.claimRow(snapshot.id, row.id, commandId)) return;
      if (subjectKey !== undefined) activeSubjects.add(subjectKey);
      active.set(commandId, { command, check() {
        check();
        try { checkDuplicates?.(true); }
        catch (error) {
          if (!(error instanceof DuplicateRow)) throw error;
          duplicate = error.skipped;
          rejectCommandRequest(command, "policy-refused", ERROR_CATALOG.ASSISTANT_PROPOSAL_REFUSED.text);
        }
      } });
      try { result = await ports.submit(command, attribution(turn, snapshot, row)); }
      catch {
        ports.store.settleRow(snapshot.id, row.id, { state: "unknown", commandId });
        return;
      }
    } finally {
      active.delete(commandId);
      if (subjectKey !== undefined) activeSubjects.delete(subjectKey);
    }
    if (duplicate !== undefined && result.state === "rejected" && result.code === "policy-refused" && result.commandId === commandId) {
      ports.store.settleRow(snapshot.id, row.id, { state: "refused", code: "ASSISTANT_PROPOSAL_REFUSED", commandId });
      return duplicate;
    }
    const runIds = result.state !== "applied" ? [] : row.operation.kind === "run-action" ? [row.operation.runId]
      : result.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : []);
    if (result.state === "applied" && runIds.length === 1) ports.store.settleRow(snapshot.id, row.id, { state: "applied", commandId, runIds });
    // Rejected, conflicting or confirmation-required commands did not apply; anything else is not proved either way.
    else if (result.state === "rejected" || result.state === "conflict" || result.state === "confirmation-required") {
      const code = result.state === "conflict" ? "ASSISTANT_READ_STALE" : result.state === "rejected" ? ROW_REJECTION[result.code] : "ASSISTANT_PROPOSAL_REFUSED";
      ports.store.settleRow(snapshot.id, row.id, { state: "refused", code, commandId });
    } else ports.store.settleRow(snapshot.id, row.id, { state: "unknown", commandId });
    return undefined;
  }

  /** The answered reply, read back from each row's stored result: Done, Not done, or Couldn't finish this. */
  function answerReply(turn: AssistantAcceptedTurn, record: AssistantProposalRecord, skipped: ReadonlyMap<string, SkippedStart>) {
    const { snapshot } = record, [first] = snapshot.rows;
    if (first === undefined) refuse();
    const parts: AssistantReplyPart[] = [{ kind: "answered", attribution: attribution(turn, snapshot, first), at: IsoInstantSchema.parse(now()) }], lines: string[] = [];
    const text = (lead: string, row: AssistantProposalRow, tail: readonly AssistantInline[]) => { parts.push({ kind: "text", runs: [{ kind: "plain", text: lead }, ...rowRuns(row), ...tail] }); };
    // The model's replay names rows by number only; the reviewed names, EIDs and files stay in the operator's parts.
    snapshot.rows.forEach((row, index) => {
      const result = record.rows[index]?.result, n = `Row ${String(row.ordinal)}`;
      const duplicate = skipped.get(row.id);
      if (duplicate !== undefined) {
        lines.push(`${n}: skipped as a duplicate.`);
        parts.push({ kind: "text", runs: skippedRuns(row, duplicate.match) });
      } else if (result?.state === "applied" && row.operation.kind !== "run-action") {
        lines.push(`${n}: done.`);
        const workflowId = row.operation.kind === "workflow-start" ? row.operation.workflowId : requireTrustRun(ports.runs, row.operation.runId).envelope.workflow;
        for (const runId of result.runIds) parts.push(assistantSessionPart(requireTrustRun(ports.runs, runId), label(workflowId)));
      } else if (result?.state === "applied") { lines.push(`${n}: done.`); text("Done: ", row, []); }
      else if (result?.state === "refused") {
        lines.push(`${n}: not done (${result.code}).`);
        text("Not done: ", row, [{ kind: "plain", text: " — " }, { kind: "failure", code: result.code, text: "Failed" }, { kind: "plain", text: `: ${ERROR_CATALOG[result.code].text}` }]);
      } else if (result?.state === "not-started") { lines.push(`${n}: not done.`); text("Not done: ", row, []); }
      else { lines.push(`${n}: unknown.`); text("Couldn't finish this: ", row, [{ kind: "plain", text: ". Check it before trying again." }]); }
    });
    return { parts, modelText: `The operator replied yes to: ${snapshot.label}${snapshot.dryRun ? " (dry run)" : ""}. ${lines.join(" ")}` };
  }

  type Rendering = Readonly<{ conversationId: string; renderedMessageId: string; sourceMessageId: string; revision: number }>;
  type ChainDraft = Readonly<{ stepId: string; draft: AssistantProposalDraft }>;
  const proposalIdentity = (at: Rendering) => ({ id: randomUUID(), profileId: ports.current().profileId, ...at, createdAt: now() });
  const recordReviewed = (base: Parameters<typeof assistantProposalDigest>[0]) =>
    ports.store.issue(AssistantProposalSnapshotSchema.parse({ ...base, renderedDigest: assistantProposalDigest(base) }));
  const stepRows = (snapshot: AssistantProposalSnapshot, stepId: string) => {
    const step = snapshot.chainSteps?.find(step => step.stepId === stepId);
    if (step === undefined) refuse();
    return { step, rows: snapshot.rows.filter(row => step.rowIds.includes(row.id)) };
  };
  const guardedWorkflow = (operation: AssistantProposalRow["operation"] | undefined, dryRun: boolean) => {
    const source = operation?.kind === "rerun" ? ports.runs.read(operation.runId) : undefined;
    const workflowId = operation?.kind === "workflow-start" ? operation.workflowId : source?.state === "present" ? source.run.envelope.workflow : undefined;
    const descriptor = workflowId === undefined ? undefined : ports.descriptors.resolve(workflowId);
    return descriptor !== undefined && guardsStart(descriptor, dryRun) ? descriptor : undefined;
  };
  const preflight = async (operation: AssistantProposalRow["operation"] | undefined, dryRun: boolean, signal: AbortSignal) => {
    const descriptor = guardedWorkflow(operation, dryRun);
    return descriptor === undefined ? undefined : ports.guard.preflight(descriptor, signal);
  };
  const answerIsCurrent = (turn: AssistantAcceptedTurn) => {
    const owner = ports.current();
    return owner.profileId === turn.profileId && owner.epoch === turn.epoch;
  };
  const currentChainAnswer = (proposalId: string, stepId: string) => {
    const turn = ports.chainAnswerTurn?.(proposalId);
    if (turn === undefined || !answerIsCurrent(turn)) return undefined;
    const chain = ports.chainStore?.byStep(stepId);
    const step = chain?.steps.find(step => step.id === stepId);
    const approval = step?.events.findLast(event => event.phase === "approved" || event.phase === "proposal");
    return chain?.conversationId === turn.conversationId && approval?.phase === "approved" && approval.proposalId === proposalId ? turn : undefined;
  };

  return Object.freeze({
    plugin,
    open: (conversationId: string) => ports.store.open(conversationId),
    supersede: (conversationId: string) => { ports.store.supersede(conversationId); },
    /** Records the draft rendered in `renderedMessageId`, the reply to `sourceMessageId`. */
    issue(draft: AssistantProposalDraft, at: Rendering) {
      if (!canAnswerProposal(draft)) refuse();
      return recordReviewed({ ...proposalIdentity(at), label: draft.label, dryRun: draft.dryRun, options: draft.options,
        rows: draft.rows.map((row, index) => ({ ...row, id: randomUUID(), ordinal: index + 1 })) });
    },
    issueChain(drafts: readonly ChainDraft[], at: Rendering) {
      const rows: z.input<typeof AssistantProposalSnapshotSchema>["rows"] = [];
      const chainSteps = drafts.map(({ stepId, draft }) => {
        if (!canAnswerProposal(draft)) refuse();
        const members = draft.rows.map((row, index) => ({ ...row, id: randomUUID(), ordinal: rows.length + index + 1 }));
        rows.push(...members);
        return { stepId, label: draft.label, dryRun: draft.dryRun, options: draft.options, rowIds: members.map(row => row.id) };
      });
      return recordReviewed({ ...proposalIdentity(at), label: "Chain", dryRun: false, options: null, rows, chainSteps });
    },
    readChainProposal(id: string) {
      const record = ports.store.read(id);
      return record?.snapshot.chainSteps === undefined ? undefined : record;
    },
    hasCurrentChainAnswer: (proposalId: string, stepId: string) => currentChainAnswer(proposalId, stepId) !== undefined,
    async answerChain(attempt: AssistantM1Attempt, signal: AbortSignal, check: () => void, approveStep: (stepId: string) => void) {
      const bound = attempt.acceptedTurn.proposalAnswer, record = bound === null ? undefined : ports.store.read(bound.proposalId);
      const groups = record?.snapshot.chainSteps;
      if (bound === null || record === undefined || groups === undefined) refuse();
      check();
      if (!answerIsCurrent(attempt.acceptedTurn)) throw new AssistantAuthorizationError("assistant-proposal-owner-stale");
      if (!ports.store.claimAnswer({ ...bound, attempt, now: now() })) refuse();
      for (const group of groups) {
        check();
        const { rows } = stepRows(record.snapshot, group.stepId);
        const failure = await preflight(rows[0]?.operation, group.dryRun, signal);
        check();
        if (failure !== undefined) {
          for (const row of rows) ports.store.settleRow(record.snapshot.id, row.id, { state: "refused", code: failure.code, commandId: null });
          return { stepId: group.stepId, failure };
        }
        for (const row of rows) {
          const { operation } = row;
          if (operation.kind === "run-action") continue;
          const descriptor = guardedWorkflow(operation, group.dryRun);
          if (descriptor === undefined) continue;
          const value = operation.kind === "workflow-start" ? operation.submission : requireTrustRun(ports.runs, operation.runId).input.parsed.value;
          const subject = proposalSubject(descriptor, value);
          const matches = proposalDuplicates(ports.guard, descriptor, new Set([subject])).get(subject) ?? [];
          const duplicate = unreviewedDuplicate(matches, operation.admittedDuplicates ?? []);
          if (duplicate === undefined) continue;
          ports.store.settleRow(record.snapshot.id, row.id, { state: "refused", code: "ASSISTANT_PROPOSAL_REFUSED", commandId: null });
          return { stepId: group.stepId, failure: { code: "ASSISTANT_PROPOSAL_REFUSED" as const, text: "The step has a newly skipped duplicate." },
            duplicateParts: [{ kind: "text" as const, runs: skippedRuns(row, duplicate) }] };
        }
        check();
        approveStep(group.stepId);
      }
      return undefined;
    },
    async runChainStep(proposalId: string, stepId: string, signal: AbortSignal, assertCurrent: () => void,
      waitForRun: (runId: string) => Promise<void>) {
      const record = ports.store.read(proposalId), turn = currentChainAnswer(proposalId, stepId);
      if (record === undefined || turn === undefined || record.lifecycle.state !== "answered") refuse();
      const { step, rows } = stepRows(record.snapshot, stepId);
      const check = () => {
        assertCurrent();
        if (!answerIsCurrent(turn)) throw new AssistantAuthorizationError("assistant-proposal-owner-stale");
      };
      check();
      const failure = await preflight(rows[0]?.operation, step.dryRun, signal);
      check();
      if (failure !== undefined) return { failure, runIds: [] };
      const runIds: string[] = [];
      const duplicateParts: AssistantReplyPart[] = [];
      for (const row of rows) {
        const state = ports.store.read(proposalId)?.rows.find(entry => entry.rowId === row.id)?.result;
        if (state === undefined) refuse();
        if (state.state === "not-started") {
          const duplicate = await runRow(turn, record.snapshot, row, check, signal, step);
          if (duplicate !== undefined) duplicateParts.push({ kind: "text", runs: skippedRuns(row, duplicate.match) });
        }
        const result = ports.store.read(proposalId)?.rows.find(entry => entry.rowId === row.id)?.result;
        if (result?.state === "applied") {
          runIds.push(...result.runIds);
          if (row.operation.kind !== "run-action") for (const runId of result.runIds) await waitForRun(runId);
        }
        else if (result?.state === "refused" && duplicateParts.length === 0) return { failure: { code: result.code, text: ERROR_CATALOG[result.code].text }, runIds };
        else if (result?.state !== "refused") return { unknown: true as const, runIds };
        else return { failure: { code: result.code, text: ERROR_CATALOG[result.code].text }, runIds, duplicateParts };
      }
      return { runIds, duplicateParts };
    },
    /** Runs the proposal this accepted typed yes answers, row by row, each under its own claim; the model takes no part. */
    async answer(attempt: AssistantM1Attempt, signal: AbortSignal, assertCurrent: () => void) {
      const turn = AssistantAcceptedTurnSchema.parse(attempt.acceptedTurn), bound = turn.proposalAnswer, shown = bound === null ? undefined : ports.store.read(bound.proposalId);
      if (bound === null || shown === undefined || shown.snapshot.chainSteps !== undefined) refuse();
      const check = () => {
        assertCurrent();
        if (!answerIsCurrent(turn)) throw new AssistantAuthorizationError("assistant-proposal-owner-stale");
      };
      check();
      if (!ports.store.claimAnswer({ ...bound, attempt, now: now() })) refuse();
      const { snapshot } = shown, operation = snapshot.rows[0]?.operation;
      const source = operation?.kind === "rerun" ? ports.runs.read(operation.runId) : undefined;
      const workflowId = operation?.kind === "workflow-start" ? operation.workflowId : source?.state === "present" ? source.run.envelope.workflow : undefined;
      const descriptor = workflowId === undefined ? undefined : ports.descriptors.resolve(workflowId);
      if (descriptor !== undefined && guardsStart(descriptor, snapshot.dryRun)) {
        const failure = await ports.guard.preflight(descriptor, signal);
        check();
        if (failure !== undefined) {
          for (const row of snapshot.rows) ports.store.settleRow(snapshot.id, row.id, { state: "refused", code: failure.code, commandId: null });
          return { parts: [assistantFailurePart(failure.code, failure.text)], modelText: "The proposal failed preflight. Nothing was started." };
        }
      }
      const skipped = new Map<string, SkippedStart>();
      for (const row of snapshot.rows) {
        const duplicate = await runRow(turn, snapshot, row, check, signal);
        if (duplicate !== undefined) skipped.set(row.id, duplicate);
      }
      const reply = answerReply(turn, ports.store.read(snapshot.id) ?? refuse(), skipped);
      if (skipped.size === 0) return reply;
      if (workflowId === undefined) refuse("ASSISTANT_PROPOSAL_CHANGED");
      const candidates = [...skipped.values()], admitted = new Map(candidates.map(({ subject, matches }) => [subject, matches]));
      return { ...reply, include: (nextSignal: AbortSignal, nextCheck: () => void) => {
        nextCheck();
        const descriptor = startable(workflowId, snapshot.dryRun), entries = candidates.map(({ entry }) => entry);
        if (!PDF_START_WORKFLOWS.has(descriptor.id))
          return prepareStart(descriptor, snapshot.dryRun, snapshot.label, entries, nextSignal, nextCheck, admitted);
        const onbaseFiling = EmergencyContactInputSchema.parse(entries[0]?.submission).onbaseFiling;
        const roster = ports.pdfRoster?.(descriptor);
        return roster === undefined ? Promise.resolve(rosterMissing(snapshot.dryRun))
          : prepareStart(descriptor, snapshot.dryRun, snapshot.label, entries, nextSignal, nextCheck, admitted, { onbaseFiling, roster, excluded: [] });
      } };
    },
    /** The command effect hook: a proposal row's command runs only inside its own claim, unchanged, for a still-current turn. */
    /** Open proposals waiting on the operator: the launcher's needs-you count. */
    needsYou: (): number => ports.store.needsYou(now()),
    assertEffect(commandId: string, command?: CommandRequest): void {
      const entry = active.get(commandId);
      if (entry === undefined) {
        if (ports.store.hasRowCommand(commandId)) throw new AssistantAuthorizationError("assistant-effect-custody-unproved", "ASSISTANT_UNKNOWN_NOT_REPLAYABLE");
        return;
      }
      if (command !== undefined && !same(entry.command, command)) throw new AssistantAuthorizationError("assistant-command-binding-mismatch", "ASSISTANT_PROPOSAL_MISMATCH");
      entry.check();
    },
  });
}
export type AssistantTypedProposals = ReturnType<typeof createAssistantTypedProposals>;
