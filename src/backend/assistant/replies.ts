import { z } from "zod";
import { AssistantAcceptedTurnSchema, AssistantDataTargetSchema, AssistantInlineSchema, AssistantReplyPartsSchema,
  AssistantReplyPartSchema, AssistantSessionPartSchema, AssistantSessionViewSchema, AssistantValueSourceSchema,
  type AssistantAcceptedTurn, type AssistantDataTarget, type AssistantInline, type AssistantReplyPart } from "../../models/dashboard/assistant.js";
import { QueueSurfaceWireSchema, TERMINAL_QUEUE_STATUSES, UNAVAILABLE_WORKFLOW_ID, type QueueSurfaceWire } from "../../models/dashboard/projection.js";
import { PersonLookupCanonicalInput } from "../../models/workflows/person-lookup/input.js";
import { parseCanonicalInputSnapshot } from "../../models/workflow/canonical-input.js";
import type { RunRecord } from "../../models/run/record.js";
import { ERROR_CATALOG, type ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { AssistantActionBindingSchema, CommandEnvelopeSchema } from "../../rules/commands/commands.js";
import { deriveRunStatus } from "../../rules/runs/run-status.js";
import { FingerprintSchema } from "../../rules/identity/ids.js";
import { searchPartitionDay } from "../../models/dashboard/search-calendar.js";
import { hasProtectedSubject, protectedSubjectDisplay } from "../runs/start/protected-input.js";
import { AssistantToolRefusal, type AssistantToolContext } from "./plugins/plugin.js";
import { boldSegments, modelReplyLayout, type ReplyLine } from "./model-reply-layout.js";
import { ASSISTANT_REFERENCE_KINDS, type AssistantReferenceEntry, type AssistantReferenceTable } from "./references.js";

type BindingBase = Readonly<{ reference: string; entry: AssistantReferenceEntry; value: string; source?: z.input<typeof AssistantValueSourceSchema>; run?: RunRecord; rowRevision?: number }>;
export type ServerReplyBinding = BindingBase & (
  Readonly<{ kind: "value-only"; previous?: string }> | Readonly<{ kind: "target"; target: z.input<typeof AssistantDataTargetSchema> }>);
const fingerprint = (value: unknown) => sha256Hex(canonicalJsonStringify(value));
function refuse(code: "ASSISTANT_INVALID" | "ASSISTANT_READ_STALE" | "ASSISTANT_READ_UNAVAILABLE" | "ASSISTANT_LIMIT" = "ASSISTANT_READ_UNAVAILABLE"): never { throw new AssistantToolRefusal(code); }
const parts = (input: unknown) => deepFreeze(AssistantReplyPartsSchema.parse(input));

export const AssistantSessionReadSchema = z.strictObject({ session: AssistantSessionViewSchema, interrupted: z.boolean() }).nullable();
export type AssistantSessionRead = (part: z.infer<typeof AssistantSessionPartSchema>, signal?: AbortSignal) => Promise<z.infer<typeof AssistantSessionReadSchema>>;

const replyNavigation = new WeakMap<AssistantToolContext, AssistantDataTarget>();
export function setAssistantNavigation(context: AssistantToolContext, input: z.input<typeof AssistantDataTargetSchema>): void {
  const target = deepFreeze(AssistantDataTargetSchema.parse(input)), prior = replyNavigation.get(context);
  if (prior !== undefined && canonicalJsonStringify(prior) !== canonicalJsonStringify(target)) refuse("ASSISTANT_INVALID");
  replyNavigation.set(context, target);
}
export function assistantNavigation(context: AssistantToolContext): AssistantDataTarget | undefined {
  return replyNavigation.get(context);
}

function personIdentity(row: RunRecord, entry?: AssistantReferenceEntry) {
  if (hasProtectedSubject(row.input.parsed.protectedBindings)) refuse();
  if (row.envelope.workflow !== "person-lookup" || !["single", "operation-member"].includes(row.envelope.shape)) refuse();
  let canonical: z.infer<typeof PersonLookupCanonicalInput>;
  try { canonical = parseCanonicalInputSnapshot(PersonLookupCanonicalInput, row.input.parsed); } catch { return refuse(); }
  if (canonical.mode !== "search" || entry !== undefined &&
    (!("emplId" in canonical) || canonical.emplId === undefined || canonical.emplId !== entry.expand || !["P", "E"].includes(entry.kind))) refuse("ASSISTANT_READ_STALE");
  return { runId: row.envelope.runId, inputSchemaHash: row.input.parsed.schemaHash, inputFingerprint: FingerprintSchema.parse(fingerprint(canonical)) };
}

export function assistantPersonTarget(row: RunRecord): Extract<AssistantDataTarget, { kind: "person" }> {
  return { kind: "person", identityRef: personIdentity(row) };
}

export function assistantPersonBinding(table: AssistantReferenceTable, reference: string, row: RunRecord): ServerReplyBinding {
  const entry = table.resolve(reference, ["P", "E"]), identityRef = personIdentity(row, entry);
  const binding: ServerReplyBinding = { kind: "target", reference, entry, value: entry.display, rowRevision: row.version, run: structuredClone(row), target: { kind: "person", identityRef } };
  return deepFreeze(binding);
}

function valueInline(binding: Extract<ServerReplyBinding, { kind: "value-only" }>, protectedSubject: boolean): AssistantInline {
  const row = binding.run;
  if (protectedSubject) refuse();
  const source = binding.source === undefined ? undefined : AssistantValueSourceSchema.parse(binding.source);
  if (source !== undefined && source.valueFingerprint !== fingerprint(binding.value)) refuse("ASSISTANT_READ_STALE");
  if (source?.kind === "run-input" && (row === undefined || source.runId !== row.envelope.runId || source.inputSchemaHash !== row.input.parsed.schemaHash
    || source.inputFingerprint !== fingerprint(row.input.parsed.value))) refuse("ASSISTANT_READ_STALE");
  return AssistantInlineSchema.parse({ kind: "value", value: binding.value,
    ...(binding.previous === undefined ? {} : { previous: binding.previous }), ...(source === undefined ? {} : { source }) });
}

function targetInline(binding: Extract<ServerReplyBinding, { kind: "target" }>, entry: AssistantReferenceEntry, protectedSubject: boolean): AssistantInline {
  const row = binding.run;
  const target = AssistantDataTargetSchema.parse(binding.target);
  if (target.kind === "person") {
    if (row === undefined || canonicalJsonStringify(personIdentity(row, entry)) !== canonicalJsonStringify(target.identityRef)) refuse("ASSISTANT_READ_STALE");
  } else if (target.kind === "run") {
    if (row === undefined || entry.kind !== "R" || entry.target !== row.envelope.runId || target.runId !== row.envelope.runId
      || target.day !== searchPartitionDay(new Date(row.envelope.enqueuedAt))) refuse("ASSISTANT_READ_STALE");
  } else refuse();
  return AssistantInlineSchema.parse({ kind: "link", label: protectedSubject ? "Protected test subject" : binding.value, target });
}

function bindingInline(binding: ServerReplyBinding, table: AssistantReferenceTable): AssistantInline {
  const entry = table.resolve(binding.reference, ASSISTANT_REFERENCE_KINDS);
  if (canonicalJsonStringify(entry) !== canonicalJsonStringify(binding.entry) || binding.value !== entry.display) refuse("ASSISTANT_READ_STALE");
  const row = binding.run;
  if (row !== undefined && ((binding.rowRevision ?? entry.version) !== row.version || entry.version !== undefined && entry.version !== row.version)) refuse("ASSISTANT_READ_STALE");
  const protectedSubject = row !== undefined && hasProtectedSubject(row.input.parsed.protectedBindings);
  return binding.kind === "value-only" ? valueInline(binding, protectedSubject) : targetInline(binding, entry, protectedSubject);
}

const REPLY_LIST_ITEMS = 20;
const LAID_OUT_REPLY_BYTES = 60_000;
function laidOutReply(modelText: string, runs: (text: string) => AssistantInline[]): AssistantReplyPart[] {
  const inline = (text: string, strong = false) => boldSegments(text).flatMap(segment => {
    const said = runs(segment.text), bold = (strong || segment.bold) && !said.some(run => run.kind === "plain" && /\p{N}/u.test(run.text));
    return said.map((run): AssistantInline => bold && run.kind === "plain" ? { kind: "bold", text: run.text } : run);
  });
  const item = (line: ReplyLine, strong = false) => line.flatMap(text => inline(text, strong)).reduce<AssistantInline[]>((joined, run) => {
    const last = joined.at(-1);
    return last?.kind === "plain" && run.kind === "plain" ? [...joined.slice(0, -1), { kind: "plain", text: last.text + run.text }] : [...joined, run];
  }, []);
  return modelReplyLayout(modelText).flatMap((block): AssistantReplyPart[] => {
    if (block.kind !== "list") return [{ kind: "text", runs: item([block.text], block.kind === "heading") }];
    const { items, start } = block;
    return Array.from({ length: Math.ceil(items.length / REPLY_LIST_ITEMS) }, (_, page) => ({ kind: "bullets",
      items: items.slice(page * REPLY_LIST_ITEMS, (page + 1) * REPLY_LIST_ITEMS).map(line => item(line)), ...(start === undefined ? {} : { start: start + page * REPLY_LIST_ITEMS }) }));
  });
}

export function resolveAssistantReply(modelText: string, table: AssistantReferenceTable, bindings: readonly ServerReplyBinding[],
  following: readonly AssistantReplyPart[] = []): readonly AssistantReplyPart[] {
  z.string().min(1).max(8000).parse(modelText);
  const facts = new Map<string, AssistantInline>();
  for (const binding of bindings) {
    if (facts.has(binding.reference)) refuse("ASSISTANT_INVALID");
    facts.set(binding.reference, bindingInline(binding, table));
  }
  const runs = (text: string) => table.segments(text).map((segment): AssistantInline => segment.kind === "text" ? { kind: "plain", text: segment.text }
    : facts.get(segment.token) ?? refuse());
  const unchanged = parts([{ kind: "text", runs: runs(modelText) }]), laidOut = laidOutReply(modelText, runs), whole = [...laidOut, ...following];
  return AssistantReplyPartsSchema.safeParse(whole).success
    && Buffer.byteLength(JSON.stringify(whole)) <= LAID_OUT_REPLY_BYTES ? parts(laidOut) : unchanged;
}

export function assistantListParts(rows: readonly (readonly AssistantInline[])[], proof?: Readonly<{ complete: boolean; total: number; target: z.input<typeof AssistantDataTargetSchema> }>): readonly AssistantReplyPart[] {
  const items = z.array(z.array(AssistantInlineSchema).min(1).max(500)).min(1).parse(rows);
  if (items.length <= 8) return parts([{ kind: "bullets", items }]);
  if (proof?.complete !== true || proof.total !== items.length || !Number.isSafeInteger(proof.total)) refuse("ASSISTANT_LIMIT");
  const target = AssistantDataTargetSchema.parse(proof.target);
  if (target.kind !== "queue") refuse();
  return parts([{ kind: "text", runs: [{ kind: "plain", text: `${String(proof.total)} results. ` }, { kind: "link", label: "Show in Queue", target }] }]);
}

export function assistantProposalParts(rows: readonly (readonly AssistantInline[])[]): readonly AssistantReplyPart[] {
  return parts([{ kind: "bullets", items: z.array(z.array(AssistantInlineSchema).min(1)).min(1).max(20).parse(rows) }]);
}

export function assistantFailurePart(code: ErrorCatalogCode, text = ERROR_CATALOG[code].text): AssistantReplyPart {
  return deepFreeze(AssistantReplyPartSchema.parse({ kind: "text", runs: [{ kind: "failure", code, text: "Failed" }, { kind: "plain", text: `: ${text}` }] }));
}

export function assistantSkippedRunLink(run: RunRecord, label: string): AssistantInline {
  return AssistantInlineSchema.parse({ kind: "link", label,
    target: { kind: "run", runId: run.envelope.runId, day: searchPartitionDay(new Date(run.envelope.enqueuedAt)), section: "logs" } });
}

export function assistantAnsweredPart(turn: AssistantAcceptedTurn, command: z.input<typeof CommandEnvelopeSchema>, binding: z.input<typeof AssistantActionBindingSchema>, at: string) {
  const accepted = AssistantAcceptedTurnSchema.parse(turn), envelope = CommandEnvelopeSchema.parse(command), action = AssistantActionBindingSchema.parse(binding);
  if (envelope.source !== "assistant" || Date.parse(at) < Date.parse(accepted.acceptedAt) || Date.parse(envelope.requestedAt) < Date.parse(accepted.acceptedAt)) refuse();
  if (action.kind === "proposal" && (accepted.proposalAnswer === null || accepted.proposalAnswer.proposalId !== action.proposalId)) refuse("ASSISTANT_READ_STALE");
  return deepFreeze(AssistantReplyPartSchema.parse({ kind: "answered", at, attribution: { kind: "assistant", requestedBy: envelope.requestedBy,
    profileId: accepted.profileId, conversationId: accepted.conversationId, acceptedMessageId: accepted.messageId, binding: action } }));
}

export function assistantSessionPart(row: RunRecord, workflowLabel: string) {
  return deepFreeze(AssistantSessionPartSchema.parse({ kind: "session", runId: row.envelope.runId,
    label: protectedSubjectDisplay(row.input.parsed.protectedBindings, () => ({ title: row.displayName ?? workflowLabel })).title, meta: deriveRunStatus(row) }));
}

function sessionStop(row: RunRecord, surface: QueueSurfaceWire, stored: z.infer<typeof AssistantSessionPartSchema>) {
  const eligible = surface.actions.filter(action => action.kind === "command" && action.command === "cancel");
  if (eligible.length > 1 || eligible.some(action => action.kind !== "command" || action.expectedVersion !== row.version)) refuse("ASSISTANT_READ_STALE");
  return row.lifecycle.state === "terminal" || row.cancelRequested === true || TERMINAL_QUEUE_STATUSES.has(surface.status) || surface.status === "cancelling" || eligible.length === 0
    ? null : { runId: stored.runId, descriptor: eligible[0] };
}

export function readAssistantSession(part: z.infer<typeof AssistantSessionPartSchema>, readCurrent: (runId: string) => Readonly<{ run: RunRecord; surface: QueueSurfaceWire }> | undefined) {
  const stored = AssistantSessionPartSchema.parse(part), current = readCurrent(stored.runId);
  if (current === undefined) return refuse();
  const row = current.run, surface = QueueSurfaceWireSchema.parse(current.surface);
  if (row.envelope.runId !== stored.runId || surface.runId !== stored.runId || surface.itemId !== row.envelope.itemId
    || surface.workflowId !== (surface.workflowUnavailable === true ? UNAVAILABLE_WORKFLOW_ID : row.envelope.workflow) || surface.traceId !== row.envelope.traceId || Number(surface.rowRevision) !== Number(row.version)) refuse("ASSISTANT_READ_STALE");
  const stop = sessionStop(row, surface, stored);
  return deepFreeze(AssistantSessionViewSchema.parse({ runId: stored.runId, rowRevision: row.version,
    label: protectedSubjectDisplay(row.input.parsed.protectedBindings, () => ({ title: surface.title })).title, meta: surface.status, state: surface.status, stop }));
}
