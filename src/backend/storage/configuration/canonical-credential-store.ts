import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { fsyncPath } from "../private-path.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { sameDirectory, createPrivateLock, noSymlinkAncestry, readPrivateFile, removeExactPath, statDirectory, type DirectoryIdentity } from "./credential-safe-file.js";
import { maxBytes } from "./canonical-credential-format.js";
import { encode } from "./canonical-credential-crypto.js";
import { credentialAccess } from "./canonical-credential-access.js";
import { credentialWrites, type CredentialWrites } from "./canonical-credential-writes.js";
import { duoRecords } from "./canonical-duo-records.js";
import { duoSettings } from "./canonical-duo-settings.js";
import { duoCommit } from "./canonical-duo-commit.js";
import { type CanonicalCredentialKind, type CanonicalCredentialRecord, CanonicalCredentialError } from "./canonical-credential-errors.js";

export { type CanonicalCredentialKind, type CanonicalCredentialRecord, CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";
export { CanonicalCredentialPublicationSourceSchema, type CanonicalCredentialPublicationSource, CanonicalCredentialHeadSchema,
  type CanonicalCredentialHead } from "./canonical-credential-format.js";
export const MAX_CANONICAL_CREDENTIAL_BYTES = maxBytes;
export { CanonicalCredentialOperationSchema, canonicalCredentialHeadReading } from "./canonical-credential-paths.js";
export * from "./canonical-credential-startup.js";
export * from "./canonical-credential-snapshots.js";
export * from "./canonical-credential-conversion.js";
export * from "./canonical-credential-signup.js";
export * from "./canonical-credential-erasure.js";
export function createCanonicalCredentials(admission: RuntimeAdmission,
  options: Readonly<{ afterReplace?: (target: CanonicalCredentialKind | "head") => void; clock?: Clock }> = {}) {
  return canonicalCredentialOwner(admission, options, () => admission.checks.assertCredentialRead(), options.clock ?? systemClock);
}

export function createStoppedProtectedSettingsStore(admission: RuntimeAdmission) {
  admission.upgrade.assertStoppedProtectedSettingsUpgrade();
  const owner = canonicalCredentialOwner(admission, { beforeReplace: () => admission.upgrade.assertStoppedProtectedSettingsWrite() }, () => admission.upgrade.assertStoppedProtectedSettingsUpgrade());
  return Object.freeze({
    read: () => owner.readRecord("protected"),
    convert: async (source: CanonicalCredentialRecord, at: string) => {
      const { convertProtectedSettings } = await import("./protected-settings-upgrade.js");
      if (typeof source.value !== "object" || source.value === null || Reflect.get(source.value, "schemaVersion") !== 4) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
      const current = owner.readRecord("protected");
      if (current === undefined || canonicalJsonStringify(current) !== canonicalJsonStringify(source)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
      const next = convertProtectedSettings(source.value, at);
      if (next.record.revision !== source.revision + 1) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
      return owner.replaceRecord("protected", source.revision, next);
    },
  });
}

function chatTransaction({ read, replace, locked, translate }: CredentialWrites, assertLease: () => void) {
  return Object.freeze({
    read() {
      try { assertLease(); return read("chatgpt"); } catch (error) { return translate(error); }
    },
    replace(value: unknown, expectedRevision: number | null) {
      try { return locked(() => { assertLease(); return replace("chatgpt", expectedRevision, value); }); }
      catch (error) { return translate(error); }
    },
  });
}

function chatLease(writes: CredentialWrites, chatLeasePath: string, bytes: Buffer) {
  const { directory, ancestry, assertCurrent, locked, readHead, epoch } = writes;
  let identity: DirectoryIdentity | undefined;
  const lease = { active: false };
  function assertLease(): void {
    if (!lease.active) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    assertCurrent();
    const file = readPrivateFile(chatLeasePath, { label: "lock", maxBytes: 4096 });
    if (identity === undefined || file === undefined || !sameDirectory(file.identity, identity)
      || !file.bytes.equals(bytes)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  }
  function acquire() {
    locked(() => {
      readHead();
      if (!createPrivateLock(chatLeasePath, directory, bytes, () => {
        const file = readPrivateFile(chatLeasePath, { label: "lock", maxBytes: 4096 });
        if (file === undefined || !file.bytes.equals(bytes)) return false;
        identity = file.identity; return true;
      })) throw new CanonicalCredentialError("CREDENTIAL_BUSY");
      lease.active = true; epoch.value++;
    });
  }
  function release() {
    if (identity === undefined || !noSymlinkAncestry(directory, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
    statDirectory(directory, "canonical credential head", 0o700);
    const file = readPrivateFile(chatLeasePath, { label: "lock", maxBytes: 4096 });
    if (file === undefined || !file.bytes.equals(bytes)) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
    removeExactPath(chatLeasePath, identity, false, "credential-operation-lease-changed"); fsyncPath(directory);
  }
  return Object.assign(lease, { assertLease, acquire, release, identity: () => identity });
}

function bindChatOperation(writes: CredentialWrites) {
  const { directory, binding, admission } = writes;
  const translate: CredentialWrites["translate"] = writes.translate;
  const chatLeasePath = join(directory, `.${binding.profileId}.chatgpt.lock`);
  return async function withChatGptOperation<T>(body: (tx: Readonly<{ read(): CanonicalCredentialRecord | undefined;
    replace(value: unknown, expectedRevision: number | null): CanonicalCredentialRecord }>) => Promise<T>): Promise<T> {
    let settledBodyError: { error: unknown } | undefined;
    const bytes = encode({ nonce: randomUUID() });
    const operation = chatLease(writes, chatLeasePath, bytes);
    try {
      operation.acquire();
      let outcome: { result: T } | { error: unknown };
      try {
        const result = await body(chatTransaction(writes, operation.assertLease));
        try { operation.assertLease(); } catch (error) { translate(error); }
        outcome = { result };
      } catch (error) { outcome = { error }; }
      operation.active = false;
      if ("error" in outcome && hasUnprovedSourceClosure(outcome.error)) {
        admission.retainSourceClosure(outcome.error);
        retainUnprovedSourceOwners(outcome.error, { admission, processLock: { path: chatLeasePath, identity: operation.identity(), bytes } });
        settledBodyError = { error: outcome.error }; throw outcome.error;
      }
      try {
        operation.release();
      } catch (cleanup) {
        throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN", { cause: "error" in outcome
          ? new AggregateError([outcome.error, cleanup], "credential operation and lease closure failed", { cause: cleanup }) : cleanup });
      }
      if ("error" in outcome) { settledBodyError = { error: outcome.error }; throw outcome.error; }
      return outcome.result;
    } catch (error) {
      operation.active = false;
      const identity = operation.identity();
      if (hasUnprovedSourceClosure(error)) {
        admission.retainSourceClosure(error);
        if (identity !== undefined) retainUnprovedSourceOwners(error, { admission, processLock: { path: chatLeasePath, identity, bytes } });
      }
      if (settledBodyError !== undefined && Object.is(settledBodyError.error, error)) throw error;
      translate(error);
    }
  };
}

function canonicalCredentialOwner(admissionInput: RuntimeAdmission,
  options: Readonly<{ beforeReplace?: () => void; afterReplace?: (target: CanonicalCredentialKind | "head") => void }>, assertRead: () => void,
  clock: Clock = systemClock) {
  const writes = credentialWrites(credentialAccess(admissionInput, options, assertRead, clock));
  const { assertCurrent, read, locked, replace } = writes;
  const translate: CredentialWrites["translate"] = writes.translate;
  const records = duoRecords(writes);
  return Object.freeze({ assertCurrent,
    readRecord(kind: CanonicalCredentialKind): CanonicalCredentialRecord | undefined { try { return read(kind); } catch (error) { translate(error); } },
    replaceRecord(kind: "protected" | "duo", expectedRevision: number | null, value: unknown): CanonicalCredentialRecord {
      try {
        if (kind !== "protected" && kind !== "duo") throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
        return locked(() => replace(kind, expectedRevision, value));
      } catch (error) { translate(error); }
    },
    ...duoSettings(records),
    ...duoCommit(records),
    withChatGptOperation: bindChatOperation(writes),
  });
}
