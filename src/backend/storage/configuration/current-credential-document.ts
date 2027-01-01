import { z } from "zod";
import { CredentialDocumentSchema, type CredentialDocument } from "../../../models/config/credential-document.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsNameSchema, markProtectedSettingsPatch,
  type ProtectedSettingsApplyInput } from "../../../models/config/protected-settings.js";
import { encodePrivate } from "../../../rules/validation/private-equal.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { privateEqual, lastApplied, validateDocumentHistory } from "./credential-document.js";

export { credentialHistoryValueIds } from "./credential-document.js";

export interface CredentialStoreIds { readonly randomUUID: () => string; }

const MAX_CREDENTIAL_DOCUMENT_BYTES = 16 * 1024 * 1024;

export function authenticateDocument(input: unknown): CredentialDocument {
  const parsed = CredentialDocumentSchema.safeParse(input);
  if (!parsed.success) throw new Error("credential store protected.json is malformed");
  validateDocumentHistory(parsed.data);
  if (encodePrivate(parsed.data).byteLength > MAX_CREDENTIAL_DOCUMENT_BYTES) throw new Error("document-too-large: credential store protected.json exceeds its private bound");
  return deepFreeze(parsed.data);
}

export function exactLastReplay(
  document: CredentialDocument,
  request: ProtectedSettingsApplyInput,
): "exact" | "divergent" | "none" {
  const latest = document.history.at(-1);
  if (latest === undefined) return "none";
  if (latest.receipt.commandId !== request.commandId) return "none";
  return document.latestRequest?.kind === "apply" && privateEqual(document.latestRequest.request, request) ? "exact" : "divergent";
}

export function buildNext(ids: CredentialStoreIds, document: CredentialDocument, request: ProtectedSettingsApplyInput): CredentialDocument {
  if (!Number.isSafeInteger(document.record.revision + 1)) throw new Error("credential-revision-overflow");
  const entries = new Map<string, unknown>(Object.entries(document.record.entries));
  const setValueIds: Record<string, string> = {};
  const allocated = new Set([
    ...Object.values(document.record.entries).map(({ valueId }) => valueId),
    ...document.history.flatMap(({ setValueIds: ids }) => Object.values(ids)),
    ...document.retiredLegacy.valueIds,
  ]);
  for (const name of ProtectedSettingsNameSchema.options) {
    const operation = request.entries[name];
    if (operation === undefined) continue;
    if ("clear" in operation) {
      entries.delete(name);
      continue;
    }
    const valueId = z.uuid().parse(ids.randomUUID());
    if (allocated.has(valueId)) throw new Error("credential value identity generation collided");
    allocated.add(valueId);
    setValueIds[name] = valueId;
    entries.set(name, { valueId, value: operation.set, updatedAt: request.updatedAt });
  }
  return authenticateDocument({
    schemaVersion: 5,
    historyBaseRevision: document.historyBaseRevision, retiredLegacy: document.retiredLegacy,
    latestRequest: { kind: "apply", request },
    record: {
      schemaVersion: 2,
      revision: document.record.revision + 1,
      protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH,
      entries: Object.fromEntries(entries),
      lastApplied: lastApplied(request),
    },
    history: [...document.history, {
      receipt: {
        commandId: request.commandId,
        commandFingerprint: request.commandFingerprint,
        expectedRevision: request.expectedRevision,
        protectedSchemaHash: request.protectedSchemaHash,
        writeId: request.writeId,
        updatedAt: request.updatedAt,
      },
      marked: markProtectedSettingsPatch(request.entries),
      setValueIds,
    }],
  });
}
