import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { CredentialEntryWriter, CredentialStore, CredentialStoreApplyOutcome } from "../../../models/config/credential-store.js";
import { CredentialDocumentSchema, type CredentialDocument } from "../../../models/config/credential-document.js";
import { CredentialStoreCommitUncertainError } from "../../../models/config/credential-commit-error.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema, ProtectedSettingsNameSchema, markProtectedSettingsPatch,
  type ProtectedSettingsApplyInput, type ProtectedSettingsName, type ProtectedStoreRecord } from "../../../models/config/protected-settings.js";
import { SettingsApplyRefusalSchema, type SettingsApplyRejectionCode } from "../../../models/config/settings.js";
import { encodePrivate } from "../../../rules/validation/private-equal.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { CanonicalCredentialError, CredentialMaintenanceHold, createCanonicalCredentials, type CanonicalCredentialRecord } from "./canonical-credential-store.js";
import { privateEqual, lastApplied, validateDocumentHistory } from "./credential-document.js";
import { assertCredentialStoreOwner, registerCredentialStoreOwner } from "./credential-store-identity.js";

export { CredentialHistoryEntrySchema, CredentialDocumentSchema, type CredentialDocument, initialDocument } from "../../../models/config/credential-document.js";
export { credentialHistoryValueIds } from "./credential-document.js";
export { assertCredentialStoreOwner };

class CredentialRecordInvalidError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "credential store protected.json is malformed", { cause });
    this.name = "CredentialRecordInvalidError";
  }
}

export function credentialPresenceUnreadable(error: unknown): boolean {
  if (hasUnprovedSourceClosure(error)) return false;
  return error instanceof CanonicalCredentialError || error instanceof CredentialMaintenanceHold || error instanceof CredentialRecordInvalidError;
}

const MAX_CREDENTIAL_DOCUMENT_BYTES = 16 * 1024 * 1024;

export function authenticateDocument(input: unknown): CredentialDocument {
  const parsed = CredentialDocumentSchema.safeParse(input);
  if (!parsed.success) throw new Error("credential store protected.json is malformed");
  validateDocumentHistory(parsed.data);
  if (encodePrivate(parsed.data).byteLength > MAX_CREDENTIAL_DOCUMENT_BYTES) throw new Error("document-too-large: credential store protected.json exceeds its private bound");
  return deepFreeze(parsed.data);
}

const ProtectedSettingsApplyPreflightSchema = ProtectedSettingsApplyInputSchema
  .omit({ entries: true })
  .extend({ entries: z.unknown() });
export interface CredentialStoreIds { readonly randomUUID: () => string; }
export interface CredentialStoreHooks {
  readonly beforeRename?: () => void;
  readonly afterRename?: () => void;
}
export interface CredentialStoreOptions {
  readonly admission: RuntimeAdmission;
  readonly stateRoot: string;
  readonly ids?: CredentialStoreIds;
  readonly hooks?: CredentialStoreHooks;
}
function frozenRefusal(
  code: SettingsApplyRejectionCode,
  message: string,
): CredentialStoreApplyOutcome {
  return deepFreeze(SettingsApplyRefusalSchema.parse({ state: "rejected", code, message }));
}

function conflict(currentRevision: number, expectedRevision: number): CredentialStoreApplyOutcome {
  return deepFreeze(SettingsApplyRefusalSchema.parse({
    state: "conflict",
    currentRevision,
    message: `credential revision ${String(expectedRevision)} is stale; current revision is ${String(currentRevision)}`,
  }));
}

function admit(input: unknown): ProtectedSettingsApplyInput | CredentialStoreApplyOutcome {
  const preflight = ProtectedSettingsApplyPreflightSchema.safeParse(input);
  if (!preflight.success) {
    return frozenRefusal("invalid-value", "credential request is invalid");
  }
  if (preflight.data.protectedSchemaHash !== PROTECTED_SETTINGS_SCHEMA_HASH) {
    return frozenRefusal("schema-mismatch", "credential schema does not match the current catalog");
  }
  const parsed = ProtectedSettingsApplyInputSchema.safeParse(input);
  if (!parsed.success) {
    const isUnknownKey = parsed.error.issues.some((issue) => issue.code === "unrecognized_keys");
    return frozenRefusal(
      isUnknownKey ? "not-editable" : "invalid-value",
      isUnknownKey ? "credential request contains a non-editable key" : "credential request is invalid",
    );
  }
  return parsed.data;
}

export function observeCredentialPresence(store: CredentialStore, admission: RuntimeAdmission): readonly { readonly name: z.infer<typeof ProtectedSettingsNameSchema>; readonly present: boolean }[] {
  assertCredentialStoreOwner(store, admission);
  const record = store.read();
  return Object.freeze(ProtectedSettingsNameSchema.options.map(name => Object.freeze({ name, present: record.entries[name] !== undefined })));
}

function divergent(): CredentialStoreApplyOutcome {
  return frozenRefusal(
    "command-divergent",
    "credential command or write identity differs from its persisted request",
  );
}

function exactLastReplay(
  document: CredentialDocument,
  request: ProtectedSettingsApplyInput,
): "exact" | "divergent" | "none" {
  const latest = document.history.at(-1);
  if (latest === undefined) return "none";
  if (latest.receipt.commandId !== request.commandId) return "none";
  return document.latestRequest?.kind === "apply" && privateEqual(document.latestRequest.request, request) ? "exact" : "divergent";
}

function historyReusesIdentity(
  document: CredentialDocument,
  request: ProtectedSettingsApplyInput,
): boolean {
  return document.retiredLegacy.commandIds.includes(request.commandId) || document.retiredLegacy.writeIds.includes(request.writeId) || document.history.some(({ receipt }) => (
    receipt.commandId === request.commandId || receipt.writeId === request.writeId
  ));
}

function buildNext(ids: CredentialStoreIds, document: CredentialDocument, request: ProtectedSettingsApplyInput): CredentialDocument {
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

function evaluateReplay(
  current: CredentialDocument,
  request: ProtectedSettingsApplyInput,
): CredentialStoreApplyOutcome | undefined {
  if (current.retiredLegacy.commandIds.includes(request.commandId)) return divergent();
  const directReplay = exactLastReplay(current, request);
  if (directReplay === "exact") {
    return deepFreeze({ state: "applied" as const, record: current.record });
  }
  if (directReplay === "divergent") return divergent();
  if (request.expectedRevision !== current.record.revision) {
    return conflict(current.record.revision, request.expectedRevision);
  }
  if (historyReusesIdentity(current, request)) return divergent();
  return undefined;
}

export function parseProtectedRecord(frame: CanonicalCredentialRecord | undefined): CredentialDocument {
  if (frame === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  if (typeof frame.value === "object" && frame.value !== null && Reflect.get(frame.value, "schemaVersion") === 4) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_REQUIRED");
  try {
    const document = authenticateDocument(frame.value);
    if (frame.revision !== document.record.revision) throw new Error("credential store protected.json disagrees with its authenticated revision");
    return document;
  } catch (error) { throw new CredentialRecordInvalidError(error); }
}

function credentialAccess(options: CredentialStoreOptions) {
  const admission = requireRuntimeAdmission(options.admission);
  if (options.stateRoot.split(/[/\\]+/u).includes("..")) throw new Error("directory-integrity: raw credential path contains a '..' component");
  if (!isAbsolute(options.stateRoot) || resolve(options.stateRoot) !== options.stateRoot) throw new Error("directory-integrity: raw credential path must be canonical and absolute");
  admission.checks.assertStateRoot(options.stateRoot);
  const ids = options.ids ?? { randomUUID }, hooks = options.hooks ?? {};
  const owner = createCanonicalCredentials(admission, { afterReplace(kind) { if (kind === "protected") hooks.afterRename?.(); } });
  function translate(error: unknown): never {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    if (error instanceof CanonicalCredentialError && error.code === "CREDENTIAL_UNCERTAIN") throw new CredentialStoreCommitUncertainError(
      "credential commit reached protected.json but completion is uncertain", { cause: error });
    throw error;
  }
  function readCurrent(): CredentialDocument {
    try { return parseProtectedRecord(owner.readRecord("protected")); }
    catch (error) { translate(error); }
  }
  return { admission, hooks, owner, ids, readCurrent, parseCurrent: parseProtectedRecord, translate };
}

type CredentialAccess = ReturnType<typeof credentialAccess>;

function credentialReads({ admission, readCurrent }: CredentialAccess): Omit<CredentialStore, "apply" | "verifyReplay"> {
  return {
    read(): ProtectedStoreRecord { return readCurrent().record; },
    ownsCommandId(commandId: string): boolean {
      admission.checks.assertCredentialRead();
      const id = z.uuid().parse(commandId);
      const document = readCurrent();
      return document.retiredLegacy.commandIds.includes(id) || document.history.some(({ receipt }) => receipt.commandId === id);
    },
    lastEntryWriters() {
      admission.checks.assertCredentialRead();
      const writers: Partial<Record<ProtectedSettingsName, CredentialEntryWriter>> = {};
      for (const { receipt, marked } of readCurrent().history) {
        for (const name of ProtectedSettingsNameSchema.options) {
          const operation = marked[name];
          if (operation !== undefined) writers[name] = { commandFingerprint: receipt.commandFingerprint, operation: "set" in operation ? "set" : "clear" in operation ? "clear" : "erase" };
        }
      }
      return deepFreeze(writers);
    },
    acceptedAt(commandId: string): string | undefined {
      admission.checks.assertCredentialRead();
      const id = z.uuid().parse(commandId), latest = readCurrent().history.at(-1)?.receipt;
      return latest?.commandId === id ? latest.updatedAt : undefined;
    },
  };
}

export function createCredentialStore(options: CredentialStoreOptions): CredentialStore {
  const access = credentialAccess(options);
  const { admission, readCurrent, ids, hooks, owner, parseCurrent, translate } = access;
  const store: CredentialStore = Object.freeze({
    ...credentialReads(access),
    apply(input: ProtectedSettingsApplyInput): CredentialStoreApplyOutcome {
      admission.assertWritable();
      const request = admit(input);
      if (!("commandId" in request)) return request;
      const current = readCurrent(), replay = evaluateReplay(current, request);
      if (replay !== undefined) return replay;
      const next = buildNext(ids, current, request);
      try {
        hooks.beforeRename?.();
        const saved = owner.replaceRecord("protected", current.record.revision, next);
        try { return deepFreeze({ state: "applied" as const, record: parseCurrent(saved).record }); }
        catch (error) { throw new CredentialStoreCommitUncertainError("credential commit readback differs after replacement", { cause: error }); }
      } catch (error) {
        if (hasUnprovedSourceClosure(error)) return translate(error);
        if (error instanceof CanonicalCredentialError && error.code === "CREDENTIAL_BUSY") return frozenRefusal("lock-unavailable", "credential store lock is unavailable");
        if (error instanceof CanonicalCredentialError && error.code === "CREDENTIAL_CONFLICT") {
          const changed = readCurrent();
          return evaluateReplay(changed, request) ?? conflict(changed.record.revision, request.expectedRevision);
        }
        return translate(error);
      }
    },
    verifyReplay(input: ProtectedSettingsApplyInput): CredentialStoreApplyOutcome {
      admission.checks.assertCredentialRead();
      const request = admit(input);
      if (!("commandId" in request)) return request;
      return evaluateReplay(readCurrent(), request) ?? divergent();
    },
  });
  registerCredentialStoreOwner(store, admission);
  return store;
}
