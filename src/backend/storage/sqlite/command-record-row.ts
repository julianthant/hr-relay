import { createNativeRecordReadMemo, withoutNativeRecordReadMemo } from "./run-record-row.js";
import { validateDecodedNativeLifecycleRequest } from "./native-lifecycle-request.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AssistantCommandAttributionSchema, CommandAuditRecordSchema, StoredAuthorityCommandRecordSchema, AuthorityCommandAuditRecordSchema, CommandIdentityConflictError, RunLifecycleCommandRecordSchema, RunLifecycleCommandAuditRecordSchema } from "../../../rules/commands/commands.js";
import { SettingsInitializationCommandSchema, SettingsInitializationAuditSchema } from "../../../models/config/settings-initialization.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { CommandIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import type { CommandRowCurrent } from "../../../rules/commands/command-lifecycle.js";
import { CommandRowStateSchema, UNKNOWN_EFFECT_CODES, commandRowStateOf, commandRowTransition, nativeAuditEffect } from "../../../rules/commands/command-lifecycle.js";
import type { AuthorityRepositories } from "./authority-repositories.js";

let activeRunCommand: Readonly<{ repositories: AuthorityRepositories; request: string }> | undefined;

export function withCanonicalRunCommandScope<Result extends object>(repositories: AuthorityRepositories, request: CommandRequest,
  work: () => Result, parentCommandId?: string): Result {
  if (activeRunCommand !== undefined || !(request.family === "ocr-review" || request.family === "start" || request.family === "run" && (request.type === "retry" || request.type === "recover-run" || request.type === "cancel" || request.type === "resume"))) {
    throw new Error("canonical-run-command-scope-unavailable");
  }
  repositories.commands.assertIdentity(request, parentCommandId);
  if (canonicalJsonStringify(repositories.commands.get(request.commandId)) !== canonicalJsonStringify(request)
    || repositories.commandAudits.findByCommand(request.commandId) !== undefined) throw new Error("canonical-run-command-scope-unavailable");
  activeRunCommand = { repositories, request: canonicalJsonStringify(request) };
  try {
    const result = work();
    if ("then" in result) throw new Error("canonical-run-command-scope-must-be-synchronous");
    return result;
  } finally {
    activeRunCommand = undefined;
  }
}

export function assertCanonicalRunCommandScope(repositories: AuthorityRepositories, request: CommandRequest): void {
  if (activeRunCommand?.repositories !== repositories || activeRunCommand.request !== canonicalJsonStringify(request)) {
    throw new Error("canonical-run-command-scope-unavailable");
  }
}

export const NativeCommandRequestSchema = z.union([StoredAuthorityCommandRecordSchema, SettingsInitializationCommandSchema]);
export const NativeCommandAuditSchema = z.union([AuthorityCommandAuditRecordSchema, SettingsInitializationAuditSchema]);
type NativeAudit = z.output<typeof NativeCommandAuditSchema>;
type AuditInspection = {
  byPayload: Map<string, NativeAudit>;
  decoded: WeakMap<object, NativeAudit>;
  remainingCharacters: number;
};
let activeAuditInspection: AuditInspection | undefined;

function inspectAudits<Result>(inspect: () => Result, reuse: boolean): Result {
  return withoutNativeRecordReadMemo(() => {
    const previous = activeAuditInspection;
    activeAuditInspection = reuse
      ? { byPayload: new Map(), decoded: new WeakMap(), remainingCharacters: 8 * 1024 * 1024 }
      : undefined;
    try { return inspect(); }
    finally { activeAuditInspection = previous; }
  });
}

function readAuditPayload(payload: string, directLifecycle = false): NativeAudit {
  const scope = activeAuditInspection;
  const prior = scope?.byPayload.get(payload);
  if (prior !== undefined) return prior;
  const input: unknown = JSON.parse(payload);
  const audit = (scope !== undefined || directLifecycle) && isRunLifecycleCommand(input)
    ? RunLifecycleCommandAuditRecordSchema.parse(input)
    : NativeCommandAuditSchema.parse(input);
  if (scope === undefined) return audit;
  deepFreeze(audit);
  scope.decoded.set(audit, audit);
  if (payload.length <= scope.remainingCharacters) {
    scope.byPayload.set(payload, audit);
    scope.remainingCharacters -= payload.length;
  }
  return audit;
}

function validateAuditRecord(input: unknown): NativeAudit {
  const proved = input !== null && typeof input === "object" ? activeAuditInspection?.decoded.get(input) : undefined;
  return proved ?? NativeCommandAuditSchema.parse(input);
}

export const nativeAuditInspection = Object.freeze({ inspect: inspectAudits, readPayload: readAuditPayload, validateRecord: validateAuditRecord });

export function settledRunDeletionIds(audit: z.infer<typeof NativeCommandAuditSchema>): readonly string[] | undefined {
  if (!("kind" in audit) || audit.kind !== "run-lifecycle") return undefined;
  if (audit.request.operation === "delete" && audit.result.kind === "deletion"
    || audit.request.operation === "clear-history" && audit.result.kind === "history-deletion") return audit.result.runIds;
  return undefined;
}
const RowSchema = z.strictObject({
  id: z.string(), family: z.string(), actor_id: z.string(), parent_id: z.string().nullable(), target_id: z.string().nullable(),
  request_digest: z.string(), request_json: z.string(), state: CommandRowStateSchema,
  outcome_json: z.string().nullable(), created_at: z.string(), updated_at: z.string(),
});
const InternalTargetSchema = z.object({ runId: z.string().optional(), bundleId: z.string().optional(),
  terminal: z.object({ result: z.object({ runId: z.string() }).optional(), authorization: z.object({ runId: z.string() }).optional() }).optional() });
function isRunLifecycleCommand(input: unknown): boolean {
  return typeof input === "object" && input !== null && "kind" in input && input.kind === "run-lifecycle";
}

export function commandIdentity(input: unknown, validateLifecycle: (command: z.output<typeof RunLifecycleCommandRecordSchema>) => void = validateDecodedNativeLifecycleRequest) {
  const request = isRunLifecycleCommand(input)
    ? RunLifecycleCommandRecordSchema.parse(input)
    : NativeCommandRequestSchema.parse(input);
  if ("kind" in request && request.kind === "run-lifecycle") validateLifecycle(request);
  const family = "kind" in request ? request.kind : request.family;
  const actor = "requestedBy" in request ? request.requestedBy : "acceptance" in request ? request.acceptance.request.requestedBy : LOCAL_OPERATOR_ACTOR_ID;
  const createdAt = "requestedAt" in request ? request.requestedAt : "recordedAt" in request ? request.recordedAt
    : "initializedAt" in request ? request.initializedAt : request.acceptance.request.requestedAt;
  const internalTarget = "kind" in request && request.kind === "run-lifecycle"
    ? InternalTargetSchema.parse(request.request) : undefined;
  const target: unknown = "target" in request ? Object.entries(request.target).find(([key, value]) => key.endsWith("Id") && typeof value === "string")?.[1]
    : internalTarget?.runId ?? internalTarget?.terminal?.result?.runId ?? internalTarget?.terminal?.authorization?.runId ?? internalTarget?.bundleId;
  const targetId = typeof target === "string" ? target : null;
  return { request, family, actor, createdAt, targetId, json: canonicalJsonStringify(request) };
}
const readCommandRecord = createNativeRecordReadMemo<ReturnType<typeof commandIdentity>["request"]>();
export function lifecycleCommandFromRow(row: unknown) {
  return RunLifecycleCommandRecordSchema.parse(commandFromRow(row));
}

export function onlyLifecycleCommand(rows: readonly unknown[], ambiguity: string) {
  if (rows.length > 1) throw new Error(ambiguity);
  return rows[0] === undefined ? undefined : lifecycleCommandFromRow(rows[0]);
}

export function pauseAcknowledgment(commandId: string, audit: LifecycleReceipt | undefined, row: unknown) {
  if (!audit || String(audit.auditId) !== commandId || audit.result.kind !== "run" || audit.result.terminal
    || z.object({ outcome_json: z.string() }).parse(row).outcome_json !== canonicalJsonStringify(audit)) return undefined;
  return canonicalJsonStringify(audit.result);
}
type LifecycleReceipt = z.output<typeof RunLifecycleCommandAuditRecordSchema>;
type ReceiptRows = Readonly<{
  commands(selection: "ids" | "source", value: string): readonly unknown[];
  audits(ids: readonly string[]): readonly unknown[];
}>;

function pairedLifecycleReceipt(commands: ReadonlyMap<string, string>, raw: unknown): LifecycleReceipt {
  const row = CommandAuditRowSchema.parse(raw);
  const audit = readAuditPayload(row.payload_json, true);
  if (!("kind" in audit) || audit.kind !== "run-lifecycle" || row.id !== audit.auditId || row.id !== row.command_id
    || row.command_id !== audit.request.commandId || row.created_at !== audit.completedAt || row.code !== null
    || commands.get(row.command_id) !== canonicalJsonStringify(audit)) throw new Error("start-command-result-lifecycle-receipt-mismatch");
  return audit;
}

function matchedRunReceipts(lookups: ReceiptRows, rows: readonly unknown[]) {
  const commands = new Map<string, string>(), receipts = new Map<string, LifecycleReceipt>();
  for (const raw of rows) {
    const { commandId } = lifecycleCommandFromRow(raw), row = RowSchema.parse(raw);
    if (row.outcome_json === null || commands.has(commandId)) throw new Error("start-command-result-lifecycle-receipt-mismatch");
    commands.set(commandId, row.outcome_json);
  }
  for (const raw of lookups.audits([...commands.keys()])) {
    const audit = pairedLifecycleReceipt(commands, raw), id = audit.request.commandId;
    if (receipts.has(id)) throw new Error("start-command-result-lifecycle-receipt-mismatch");
    receipts.set(id, audit);
  }
  if (receipts.size !== commands.size) throw new Error("start-command-result-lifecycle-receipt-mismatch");
  return receipts;
}

export function bindRunReceipts(lookups: ReceiptRows) {
  return (ids: readonly string[], sourceCommandId?: string) => {
    const commands = lookups.commands("ids", JSON.stringify(z.array(CommandIdSchema).parse(ids)));
    const selected = sourceCommandId === undefined ? commands : [...commands, ...lookups.commands("source", CommandIdSchema.parse(sourceCommandId))];
    return matchedRunReceipts(lookups, selected);
  };
}

export function commandFromRow(input: unknown, validateLifecycle?: (command: unknown) => void) {
  const row = RowSchema.parse(input);
  return validateLifecycle === undefined ? readCommandRecord(row, () => decodeCommandRow(row)) : decodeCommandRow(row, validateLifecycle);
}
function decodeCommandRow(row: z.infer<typeof RowSchema>, validateLifecycle?: (command: unknown) => void) {
  const identity = commandIdentity(JSON.parse(row.request_json), validateLifecycle);
  if (row.id !== identity.request.commandId || row.family !== identity.family || row.actor_id !== identity.actor
    || row.target_id !== identity.targetId || row.request_digest !== sha256Hex(identity.json) || row.created_at !== identity.createdAt) {
    throw new Error("command-row-identity-mismatch");
  }
  if (row.outcome_json !== null) {
    const audit = readAuditPayload(row.outcome_json, true);
    if (canonicalJsonStringify(audit.request) !== identity.json || audit.completedAt !== row.updated_at
      || commandRowStateOf(nativeAuditEffect(audit)) !== row.state) throw new Error("command-row-outcome-mismatch");
  } else if (row.state !== "admitted") {
    if (!("kind" in identity.request && identity.request.kind === "bulk-parent" && row.state === "succeeded")) throw new Error("command-row-outcome-missing");
  }
  return identity.request;
}
export function insertNativeCommand(database: DatabaseSync, input: unknown, parentId?: string): number {
  const identity = commandIdentity(input);
  const existing = database.prepare("SELECT * FROM commands WHERE id=?").get(identity.request.commandId);
  const sameRequest = existing !== undefined
    && canonicalJsonStringify(commandFromRow(existing)) === identity.json && RowSchema.parse(existing).parent_id === (parentId ?? null);
  const step = commandRowTransition(existing === undefined ? { kind: "absent" } : currentOf(RowSchema.parse(existing)),
    { type: "admit", bulkParent: identity.family === "bulk-parent", sameRequest });
  if ("refused" in step) {
    if (step.refused === "command-identity-conflict") throw new CommandIdentityConflictError();
    throw new Error(step.refused);
  }
  if (step.write !== "insert") return 0;
  return Number(database.prepare("INSERT INTO commands(id,family,actor_id,parent_id,target_id,request_digest,request_json,state,outcome_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?, ?,NULL,?,?)")
    .run(identity.request.commandId, identity.family, identity.actor, parentId ?? null, identity.targetId, sha256Hex(identity.json), identity.json,
      step.state, identity.createdAt, identity.createdAt).changes);
}
function currentOf(row: z.infer<typeof RowSchema>): CommandRowCurrent {
  return { kind: "present", state: row.state, settled: row.outcome_json !== null, bulkParent: row.family === "bulk-parent" };
}
export function settleNativeCommand(database: DatabaseSync, input: unknown): void {
  const audit = isRunLifecycleCommand(input)
    ? RunLifecycleCommandAuditRecordSchema.parse(input)
    : NativeCommandAuditSchema.parse(input);
  const row = database.prepare("SELECT * FROM commands WHERE id=?").get(audit.request.commandId);
  if (row === undefined || canonicalJsonStringify(commandFromRow(row)) !== canonicalJsonStringify(audit.request)) throw new Error("command-audit-request-mismatch");
  const stored = RowSchema.parse(row), json = canonicalJsonStringify(audit);
  const step = commandRowTransition(currentOf(stored), { type: "settle", effect: nativeAuditEffect(audit), sameOutcome: stored.outcome_json === json });
  if ("refused" in step) throw new Error(step.refused);
  if (step.write === "none") return;
  const changes = Number(database.prepare("UPDATE commands SET state=?,outcome_json=?,updated_at=? WHERE id=? AND outcome_json IS NULL")
    .run(step.state, json, audit.completedAt, audit.request.commandId).changes);
  if (changes !== 1) throw new Error("command-audit-state-conflict");
}

const PredecessorCommandRowSchema = z.looseObject({ state: z.string(), outcome_json: z.string().nullable() });
const PredecessorErroredOutcomeSchema = z.looseObject({ result: z.looseObject({ state: z.literal("rejected"), code: z.enum(UNKNOWN_EFFECT_CODES) }) });
export function convertPredecessorCommandRowState(table: string, input: unknown): unknown {
  if (table !== "commands") return input;
  const row = PredecessorCommandRowSchema.safeParse(input);
  if (!row.success || row.data.state !== "refused" || row.data.outcome_json === null) return input;
  const outcome = z.string().transform((text, context) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      context.addIssue({ code: "custom", message: "invalid-json" });
      return z.NEVER;
    }
  }).pipe(PredecessorErroredOutcomeSchema).safeParse(row.data.outcome_json);
  return outcome.success ? { ...row.data, state: "uncertain" } : input;
}

export const AssistantM1NativeCommandAuditSchema = z.union([
  CommandAuditRecordSchema.safeExtend({ attribution: AssistantCommandAttributionSchema }),
  RunLifecycleCommandAuditRecordSchema.safeExtend({ attribution: AssistantCommandAttributionSchema }),
  SettingsInitializationAuditSchema.safeExtend({ attribution: AssistantCommandAttributionSchema }),
]).superRefine((audit, context) => {
  if (audit.attribution.kind === "assistant" && (!("requestedBy" in audit.request)
    || audit.attribution.requestedBy !== audit.request.requestedBy || audit.request.source !== "assistant")) {
    context.addIssue({ code: "custom", message: "command-attribution-provenance-mismatch" });
  }
});
export const AssistantM1NativeCommandRowSchema = RowSchema.extend({ attribution_json: z.string() }).superRefine((row, context) => {
  try {
    const { attribution_json, ...before } = row;
    const attribution = AssistantCommandAttributionSchema.parse(JSON.parse(attribution_json));
    if (before.outcome_json !== null) {
      const { attribution: auditAttribution, ...audit } = AssistantM1NativeCommandAuditSchema.parse(JSON.parse(before.outcome_json));
      if (canonicalJsonStringify(auditAttribution) !== canonicalJsonStringify(attribution)) throw new Error("command-attribution-mismatch");
      before.outcome_json = canonicalJsonStringify(audit);
    }
    const request = commandFromRow(before);
    if (attribution.kind === "assistant" && (!("requestedBy" in request) || request.requestedBy !== attribution.requestedBy || request.source !== "assistant")) {
      throw new Error("command-attribution-provenance-mismatch");
    }
  } catch {
    context.addIssue({ code: "custom", message: "command-m1-row-invalid" });
  }
});
const CommandAuditRowSchema = z.strictObject({ id: z.string(), command_id: z.string(), code: z.string().nullable(), payload_json: z.string(), created_at: z.string() });

export function convertAssistantCommandPairToM1(commandInput: unknown, auditInput: unknown) {
  const command = RowSchema.parse(commandInput);
  commandFromRow(command);
  const attribution = AssistantCommandAttributionSchema.parse({ kind: "unrecorded" });
  if (command.outcome_json === null) {
    if (auditInput !== null) throw new Error("command-audit-settlement-mismatch");
    return { command: AssistantM1NativeCommandRowSchema.parse({ ...command, attribution_json: canonicalJsonStringify(attribution) }), audit: null };
  }
  const row = CommandAuditRowSchema.parse(auditInput), audit = NativeCommandAuditSchema.parse(JSON.parse(row.payload_json));
  if (row.id !== audit.auditId || row.command_id !== audit.request.commandId || row.created_at !== audit.completedAt
    || row.code !== ("code" in audit.result ? audit.result.code : null)
    || row.command_id !== command.id || command.outcome_json !== canonicalJsonStringify(audit)) throw new Error("command-audit-settlement-mismatch");
  const payload_json = canonicalJsonStringify(AssistantM1NativeCommandAuditSchema.parse({ ...audit, attribution }));
  return { command: AssistantM1NativeCommandRowSchema.parse({ ...command, attribution_json: canonicalJsonStringify(attribution), outcome_json: payload_json }),
    audit: { ...row, payload_json } };
}

export function assertAssistantM1CommandIdentity(input: unknown, request: unknown, attribution: unknown, parentId?: string): void {
  const row = AssistantM1NativeCommandRowSchema.parse(input), identity = commandIdentity(request);
  if (row.request_digest !== sha256Hex(identity.json) || canonicalJsonStringify(JSON.parse(row.request_json)) !== identity.json
    || row.parent_id !== (parentId ?? null)
    || canonicalJsonStringify(JSON.parse(row.attribution_json)) !== canonicalJsonStringify(AssistantCommandAttributionSchema.parse(attribution))) {
    throw new CommandIdentityConflictError();
  }
}
