import { z } from "zod";
import { CredentialEraseInputSchema } from "../../../models/config/credential-store.js";
import { ProtectedSettingsApplyInputSchema, ProtectedSettingsLastAppliedSchema, ProtectedSettingsNameSchema, ProtectedSettingsHistoryNameSchema, ProtectedStoreRecordSchema, PROTECTED_SETTINGS_SET_MARKER, initialProtectedStoreRecord, markProtectedSettingsPatch, type ProtectedStoreRecord } from "../../../models/config/protected-settings.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { encodePrivate, privateEqual as privateEqualBounded } from "../../../rules/validation/private-equal.js";

const MAX_PRIVATE_REQUEST_BYTES = 64_000;
const MAX_CREDENTIAL_DOCUMENT_BYTES = 16 * 1024 * 1024;

const SetValueIdsSchema = z.strictObject({
  ucpathUserId: z.uuid().optional(),
  ucpathPassword: z.uuid().optional(),
  timekeeperName: z.uuid().optional(),
  sharepointOnboardingRosterUrl: z.uuid().optional(),
  activityPersonPseudonym: z.uuid().optional(),
});

const CredentialMarkedOperationSchema = z.union([
  z.strictObject({ set: z.literal(PROTECTED_SETTINGS_SET_MARKER) }),
  z.strictObject({ clear: z.literal(true) }),
  z.strictObject({ erase: z.literal(true) }),
]);

const CredentialMarkedPatchSchema = z.strictObject({
  ucpathUserId: CredentialMarkedOperationSchema.optional(),
  ucpathPassword: CredentialMarkedOperationSchema.optional(),
  timekeeperName: CredentialMarkedOperationSchema.optional(),
  sharepointOnboardingRosterUrl: CredentialMarkedOperationSchema.optional(),
  activityPersonPseudonym: CredentialMarkedOperationSchema.optional(),
});

const CredentialReplayReceiptSchema = ProtectedSettingsLastAppliedSchema.extend({ updatedAt: z.string().datetime({ offset: true }) });
export const CredentialHistoryEntrySchema = z.strictObject({ receipt: CredentialReplayReceiptSchema,
  marked: CredentialMarkedPatchSchema, setValueIds: SetValueIdsSchema });
const CredentialLatestRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("apply"), request: ProtectedSettingsApplyInputSchema }),
  z.strictObject({ kind: z.literal("erase"), request: CredentialEraseInputSchema, repairedExpectedRevision: z.number().int().safe().positive().optional() }),
]);
export const CredentialDocumentSchema = z.strictObject({
  schemaVersion: z.literal(5),
  record: ProtectedStoreRecordSchema,
  historyBaseRevision: z.number().int().safe().positive(),
  history: z.array(CredentialHistoryEntrySchema),
  retiredLegacy: z.strictObject({ commandIds: z.array(z.uuid()).max(100_000), writeIds: z.array(z.uuid()).max(100_000), valueIds: z.array(z.uuid()).max(100_000) }),
  latestRequest: CredentialLatestRequestSchema.optional(),
});

export type CredentialHistoryEntry = z.infer<typeof CredentialHistoryEntrySchema>;
export type CredentialDocument = z.infer<typeof CredentialDocumentSchema>;
export function privateEqual(left: unknown, right: unknown): boolean {
  try {
    return privateEqualBounded(left, right, MAX_PRIVATE_REQUEST_BYTES);
  } catch {
    throw new Error("credential private comparison exceeds its fixed bound");
  }
}

export function lastApplied(request: {
  readonly commandId: string;
  readonly commandFingerprint: string;
  readonly expectedRevision: number;
  readonly protectedSchemaHash: string;
  readonly writeId: string;
}) {
  return ProtectedSettingsLastAppliedSchema.parse({
    commandId: request.commandId,
    commandFingerprint: request.commandFingerprint,
    expectedRevision: request.expectedRevision,
    protectedSchemaHash: request.protectedSchemaHash,
    writeId: request.writeId,
  });
}

export function credentialHistoryValueIds(history: readonly CredentialHistoryEntry[], baseRevision: number): Map<string, string> {
  let revision = baseRevision;
  const commandIds = new Set<string>();
  const writeIds = new Set<string>();
  const valueIds = new Set<string>();
  const entries = new Map<string, string>();
  for (const entry of history) {
    const { receipt } = entry;
    if (receipt.expectedRevision !== revision || commandIds.has(receipt.commandId) || writeIds.has(receipt.writeId)) {
      throw new Error("credential history has a divergent command identity");
    }
    commandIds.add(receipt.commandId);
    writeIds.add(receipt.writeId);
    replayEntry(entry, entries, valueIds);
    revision += 1;
  }
  return entries;
}

function replayEntry({ marked, setValueIds }: CredentialHistoryEntry, entries: Map<string, string>, valueIds: Set<string>) {
  for (const name of ProtectedSettingsHistoryNameSchema.options) {
    const operation = marked[name];
    const valueId = setValueIds[name];
    if (operation === undefined || "clear" in operation || "erase" in operation) {
      if (valueId !== undefined) throw new Error("credential history has an unexpected value identity");
      if (operation !== undefined) entries.delete(name);
      continue;
    }
    if (valueId === undefined || valueIds.has(valueId)) throw new Error("credential history has an invalid value identity");
    valueIds.add(valueId);
    entries.set(name, valueId);
  }
}

function recordValueIds(record: ProtectedStoreRecord): Map<string, string> {
  return new Map(ProtectedSettingsNameSchema.options.flatMap((name) => {
    const entry = record.entries[name];
    return entry === undefined ? [] : [[name, entry.valueId] as const];
  }));
}

function sameValueIds(left: Map<string, string>, right: Map<string, string>): boolean {
  return left.size === right.size && [...left].every(([name, valueId]) => right.get(name) === valueId);
}

export function authenticateDocument(input: unknown): CredentialDocument {
  const parsed = CredentialDocumentSchema.safeParse(input);
  if (!parsed.success) throw new Error("credential store protected.json is malformed");
  const erased = new Set(parsed.data.retiredLegacy.valueIds);
  let replayed: Map<string, string>;
  try {
    replayed = new Map([...credentialHistoryValueIds(parsed.data.history, parsed.data.historyBaseRevision)].filter(([, valueId]) => !erased.has(valueId)));
  } catch {
    throw new Error("credential store protected.json has malformed identity history");
  }
  const actual = recordValueIds(parsed.data.record);
  if ([...actual.values()].some((valueId) => erased.has(valueId))
    || !sameValueIds(replayed, actual)
    || parsed.data.record.revision !== parsed.data.historyBaseRevision + parsed.data.history.length
    || !Number.isSafeInteger(parsed.data.record.revision)) {
    throw new Error("credential store protected.json disagrees with its identity history");
  }
  validateLatestRequest(parsed.data);
  if (encodePrivate(parsed.data).byteLength > MAX_CREDENTIAL_DOCUMENT_BYTES) throw new Error("document-too-large: credential store protected.json exceeds its private bound");
  return deepFreeze(parsed.data);
}

function validateLatestRequest(document: CredentialDocument) {
  const latest = document.history.at(-1);
  if (latest === undefined ? document.record.lastApplied !== undefined
    : !privateEqual(document.record.lastApplied, lastApplied(latest.receipt))) {
    throw new Error("credential store protected.json disagrees with its identity history");
  }
  validateRequestIdentity(document, latest);
  const request = document.latestRequest;
  if (request?.kind === "apply") {
    if (!privateEqual(markProtectedSettingsPatch(request.request.entries), latest?.marked)) throw new Error("credential-latest-request-invalid");
    for (const name of ProtectedSettingsNameSchema.options) {
      const choice = request.request.entries[name], entry = document.record.entries[name];
      if (choice === undefined) continue;
      if ("clear" in choice ? entry !== undefined : entry === undefined || !privateEqual(entry.value, choice.set)
        || entry.updatedAt !== request.request.updatedAt || entry.valueId !== latest?.setValueIds[name]) throw new Error("credential-latest-request-invalid");
    }
  }
}

function validateRequestIdentity(document: CredentialDocument, latest: CredentialHistoryEntry | undefined) {
  const request = document.latestRequest;
  if ((latest === undefined) !== (request === undefined)
    || latest !== undefined && request !== undefined && (latest.receipt.commandId !== request.request.commandId
      || latest.receipt.writeId !== request.request.writeId || latest.receipt.updatedAt !== request.request.updatedAt
      || latest.receipt.commandFingerprint !== request.request.commandFingerprint
      || latest.receipt.expectedRevision !== (request.kind === "erase" ? request.repairedExpectedRevision ?? request.request.expectedRevision : request.request.expectedRevision)
      || latest.receipt.protectedSchemaHash !== request.request.protectedSchemaHash)
    || document.history.some(entry => document.retiredLegacy.writeIds.includes(entry.receipt.writeId))) throw new Error("credential-document-history-invalid");
}

export function initialDocument(): CredentialDocument {
  return deepFreeze(CredentialDocumentSchema.parse({
    schemaVersion: 5,
    record: initialProtectedStoreRecord(),
    historyBaseRevision: 1, history: [],
    retiredLegacy: { commandIds: [], writeIds: [], valueIds: [] },
  }));
}
