import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DuoCredentialRecordSchema } from "../../../models/config/duo-credential-store.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { fsyncPath, replacePrivateFile } from "../private-path.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { sameDirectory, createPrivateLock, noSymlinkAncestry, readPrivateFile, removeExactPath, withPrivateFileLock, type DirectoryIdentity } from "./credential-safe-file.js";
import { validateDuoKeyPair } from "./duo-signing.js";
import { type Head, maxBytes } from "./canonical-credential-format.js";
import { increment, seal } from "./canonical-credential-crypto.js";
import { reenrolStageOwner } from "./canonical-credential-paths.js";
import type { CredentialAccess } from "./canonical-credential-access.js";
import { type CanonicalCredentialKind, type CanonicalCredentialRecord, CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";

function removeOwnedStage(stage: string, identity: DirectoryIdentity | undefined, bytes: Buffer) {
  const owned = readPrivateFile(stage, { label: "protected.json", maxBytes });
  if (owned !== undefined && identity !== undefined && owned.bytes.equals(bytes)
    && sameDirectory(owned.identity, identity)) {
    removeExactPath(stage, owned.identity, false, "credential-stage-changed"); fsyncPath(dirname(stage));
  }
}

function assertPublished(after: ReturnType<typeof readPrivateFile>, identity: DirectoryIdentity | undefined, bytes: Buffer) {
  if (after === undefined || identity === undefined || !after.bytes.equals(bytes)
    || !sameDirectory(after.identity, identity)) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
}

function failPublication(admission: CredentialAccess["admission"], error: unknown, replacementAttempted: boolean, translate: CredentialAccess["translate"]): never {
  if (replacementAttempted) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN", { cause: error });
  }
  return translate(error);
}

function bindPublish({ epoch, admission, binding, options, ownedStages, assertCurrent, translate }: CredentialAccess) {
  return function publish(path: string, bytes: Buffer, kind?: CanonicalCredentialKind,
    stage = join(dirname(path), `.${binding.profileId}.${randomUUID()}.canonical.tmp`)): void {
    let replacementAttempted = false, stageCreated = false, identity: DirectoryIdentity | undefined;
    ownedStages.set(stage, { bytes, ...(kind === undefined ? {} : { kind }) });
    try {
      if (bytes.byteLength > maxBytes) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      assertCurrent();
      if (!createPrivateLock(stage, dirname(stage), bytes, () => {
        const file = readPrivateFile(stage, { label: "protected.json", maxBytes });
        if (file === undefined || !file.bytes.equals(bytes)) return false;
        identity = file.identity;
        ownedStages.set(stage, { bytes, identity, ...(kind === undefined ? {} : { kind }) });
        return true;
      })) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
      stageCreated = true;
      assertCurrent();
      replacementAttempted = true;
      epoch.value++;
      replacePrivateFile(stage, path);
      options.afterReplace?.(kind ?? "head");
      fsyncPath(dirname(path));
      assertCurrent();
      const after = readPrivateFile(path, { label: "protected.json", maxBytes });
      assertPublished(after, identity, bytes);
    } catch (error) {
      if (!stageCreated && error instanceof AggregateError) translate(error, "CREDENTIAL_UNCERTAIN");
      if (stageCreated && !replacementAttempted && !hasUnprovedSourceClosure(error)) {
        try {
          removeOwnedStage(stage, identity, bytes);
        } catch (cleanup) {
          translate(new AggregateError([error, cleanup], "credential publication and stage closure failed", { cause: cleanup }), "CREDENTIAL_UNCERTAIN");
        }
      }
      return failPublication(admission, error, replacementAttempted, translate);
    } finally { ownedStages.delete(stage); }
  };
}

type RecordedDiscard = Readonly<{ owner: string; validateProtected: (record: CanonicalCredentialRecord | undefined) => unknown }>;

function bindClearReenrolStages({ canonical, directory, ancestry, paths, read }: CredentialAccess) {
  return function clearReenrolStages(discard?: RecordedDiscard): void {
    const stages: string[] = [];
    for (const stageDirectory of [directory, dirname(paths.duo)]) {
      if (!noSymlinkAncestry(stageDirectory, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      for (const name of readdirSync(stageDirectory)) {
        const owner = reenrolStageOwner(canonical, stageDirectory, name);
        if (owner === undefined) continue;
        if (discard !== undefined && owner !== discard.owner) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
        stages.push(join(stageDirectory, name));
      }
    }
    const captured = new Map(stages.map(path => {
      const file = readPrivateFile(path, { label: "protected.json", maxBytes });
      if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      return [path, file] as const;
    }));
    if (discard !== undefined) discard.validateProtected(read("protected", new Set(captured.keys())));
    for (const [path, stage] of captured) {
      const current = readPrivateFile(path, { label: "protected.json", maxBytes });
      if (current === undefined || !sameDirectory(current.identity, stage.identity) || !current.bytes.equals(stage.bytes)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    }
    for (const [path, stage] of captured) {
      removeExactPath(path, stage.identity, false, "credential-reenrol-stage-changed");
      fsyncPath(dirname(path));
    }
  };
}

function bindLocked({ epoch, assertRead, assertAccess, assertCurrent, directory, binding, clearReenrolStages, admission }:
  CredentialAccess & { clearReenrolStages: (discard?: RecordedDiscard) => void }) {
  return function locked<T>(body: () => T, reenrol: boolean | RecordedDiscard = false): T {
    if (reenrol) { assertRead(); assertAccess(); } else assertCurrent();
    const before = epoch.value;
    try {
      return withPrivateFileLock(directory, `.${binding.profileId}.writer.lock`, () => {
        if (reenrol) clearReenrolStages(typeof reenrol === "object" ? reenrol : undefined); else assertCurrent();
        return body();
      });
    }
    catch (error) {
      if (epoch.value !== before && !(error instanceof CanonicalCredentialError && error.code === "CREDENTIAL_UNCERTAIN")) {
        if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
        throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN", { cause: error });
      }
      throw error;
    }
  };
}

function bindPublishRecord({ paths, options, publish, read }: CredentialAccess & { publish: ReturnType<typeof bindPublish> }) {
  return function publishRecord(kind: CanonicalCredentialKind, { head, key }: { head: Head; key: Buffer }, record: CanonicalCredentialRecord, stage?: string): CanonicalCredentialRecord {
    options.beforeReplace?.();
    publish(paths[kind], seal(head, key, kind, record), kind, stage);
    const after = read(kind);
    if (after === undefined || canonicalJsonStringify(after) !== canonicalJsonStringify(record)) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
    return after;
  };
}

function bindReplace({ read, readHead, publishRecord }: CredentialAccess & { publishRecord: ReturnType<typeof bindPublishRecord> }) {
  return function replace(kind: CanonicalCredentialKind, expectedRevision: number | null, value: unknown): CanonicalCredentialRecord {
    const current = read(kind);
    if ((current?.revision ?? null) !== expectedRevision) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
    const { head, key } = readHead();
    if (kind === "duo") {
      const next = DuoCredentialRecordSchema.parse(value), prior = current === undefined ? { credentials: [] } : DuoCredentialRecordSchema.parse(current.value);
      for (const credential of [...prior.credentials, ...next.credentials]) validateDuoKeyPair(credential.privateKeyPkcs8, credential.publicKeySpki);
      if (next.credentials.some(credential => head.retired.includes(credential.credentialId))
        || prior.credentials.some(credential => !next.credentials.some(candidate => candidate.credentialId === credential.credentialId
          && candidate.publicKeySpki === credential.publicKeySpki && candidate.privateKeyPkcs8 === credential.privateKeyPkcs8))) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
      if (canonicalJsonStringify(next.keyChanges ?? []) !== canonicalJsonStringify(prior.keyChanges ?? [])) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
      const priorRows = new Map(prior.credentials.map(row => [row.credentialId, canonicalJsonStringify(row)]));
      const nextRows = new Map(next.credentials.map(row => [row.credentialId, canonicalJsonStringify(row)]));
      if ([...prior.credentials, ...next.credentials].some(row => (row.state === "staged" || row.state === "pending" && row.reenrol === true)
        && priorRows.get(row.credentialId) !== nextRows.get(row.credentialId))) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
    }
    return publishRecord(kind, { head, key }, deepFreeze({ revision: increment(current?.revision ?? 0), value }));
  };
}

export function credentialWrites(access: CredentialAccess) {
  const publish = bindPublish(access), clearReenrolStages = bindClearReenrolStages(access);
  const locked = bindLocked({ ...access, clearReenrolStages });
  const publishRecord = bindPublishRecord({ ...access, publish });
  const replace = bindReplace({ ...access, publishRecord });
  return { ...access, publish, locked, publishRecord, replace };
}

export type CredentialWrites = ReturnType<typeof credentialWrites>;
