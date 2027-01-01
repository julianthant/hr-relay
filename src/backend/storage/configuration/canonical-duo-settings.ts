import { z } from "zod";
import { DuoCredentialRecordSchema, DuoEnrollmentScopeSchema, DuoKeyChangeReceiptSchema, DuoKeyChangeSchema, DuoKeyNameSchema,
  DuoStoredCredentialSchema, type DuoEnrollmentScope, type DuoKeyChange, type DuoStoredCredential } from "../../../models/config/duo-credential-store.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { withOperationProof } from "./credential-safe-file.js";
import { readStoredDuoRecord, encode, digest, duoSettingsKeyId } from "./canonical-credential-crypto.js";
import { PLATFORM_DUO_MIGRATION_OWNER, reenrolStagePath } from "./canonical-credential-paths.js";
import { publishable, removalRecord, type DuoRecords } from "./canonical-duo-records.js";
import { CanonicalCredentialError, type CanonicalCredentialRecord } from "./canonical-credential-errors.js";

function platformMigration({ canonical, read, readHead, locked, retireHead, publishDuo, finishDuoRemoval, translate }: DuoRecords) {
  return {
    dropPlatformDuoCredentials(): void {
      try { locked(() => {
        finishDuoRemoval(readHead().head);
        const frame = read("duo");
        if (frame === undefined) return;
        const { record, platformIds: ids } = readStoredDuoRecord(frame.value);
        if (ids.length === 0) return;
        const { head, key } = readHead();
        const next = DuoCredentialRecordSchema.parse({ ...record, credentials: record.credentials.filter(row => !ids.includes(row.credentialId)) });
        if (!publishable({ ...head, retired: [...head.retired, ...ids] }, next)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
        retireHead(head, key, ids, reenrolStagePath(canonical, PLATFORM_DUO_MIGRATION_OWNER, "head"));
        publishDuo(frame.revision, next, reenrolStagePath(canonical, PLATFORM_DUO_MIGRATION_OWNER, "duo"));
      }, true); } catch (error) { return translate(error); }
    },
  };
}

function duoKeySettings({ read, readHead, translate }: DuoRecords) {
  return {
    readDuoSettings() {
      try {
        return withOperationProof(() => {
          const proof = readHead(), frame = read("duo"), head = readHead(proof).head;
          if (head.revision !== proof.head.revision) throw new CanonicalCredentialError("CREDENTIAL_BUSY");
          const credentials = frame === undefined ? [] : DuoCredentialRecordSchema.parse(frame.value).credentials;
          if (credentials.some(row => head.retired.includes(row.credentialId))) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
          const used = new Map(head.counters.map(row => [row.credentialId, row.lastUsedAt]));
          return { revision: frame?.revision ?? 0, keys: credentials.filter(row => row.state === "ready").map(row => {
            const lastUsedAt = used.get(row.credentialId);
            return { id: duoSettingsKeyId(row.credentialId), shortId: row.credentialId.slice(0, 8), addedAt: row.createdAt,
              ...(row.name === undefined ? {} : { name: row.name }), ...(lastUsedAt === undefined ? {} : { lastUsedAt }) };
          }) };
        });
      } catch (error) { return translate(error); }
    },
  };
}

function duoChanges({ admission, canonical, readHead, readDuo, locked, publishHead, publishDuo, finishDuoRemoval, translate }: DuoRecords) {
  return {
    changeDuoKey(input: DuoKeyChange, at: string): "changed" | "name-in-use" {
      try { return locked(() => {
        admission.assertProfileRuntime();
        const request = DuoKeyChangeSchema.parse(input), requestDigest = digest(encode(request));
        finishDuoRemoval(readHead().head);
        const { revision, record } = readDuo(), { head, key } = readHead();
        const prior = record.keyChanges?.find(change => change.commandId === request.commandId);
        if (prior?.requestDigest === requestDigest) return "changed";
        const row = record.credentials.find(credential => duoSettingsKeyId(credential.credentialId) === request.keyId);
        if (prior !== undefined || revision !== request.expectedRevision || row?.state !== "ready"
          || head.retired.includes(row.credentialId)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
        const { commandId, keyId, expectedRevision, kind } = request;
        const receipt = DuoKeyChangeReceiptSchema.parse({ commandId, keyId, expectedRevision, kind, at, requestDigest });
        const stage = reenrolStagePath(canonical, commandId, "duo");
        if (request.kind === "rename") {
          const name = request.name, comparable = name.normalize("NFKC").toLowerCase();
          if (record.credentials.some(credential => credential !== row && credential.state === "ready"
            && credential.name?.normalize("NFKC").toLowerCase() === comparable)) return "name-in-use";
          publishDuo(revision, { ...record, credentials: record.credentials.map(credential => credential === row ? { ...row, name } : credential),
            keyChanges: [...(record.keyChanges ?? []), receipt] }, stage);
        } else {
          const removal = { credentialId: row.credentialId, receipt: { ...receipt, kind: "remove" as const } };
          const next = removalRecord(record, removal), retired = [...head.retired, row.credentialId];
          if (!publishable({ ...head, retired }, next)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
          publishHead(head, key, { retired, counters: head.counters.filter(counter => counter.credentialId !== row.credentialId),
            duoRemoval: { ...removal, nextDigest: digest(encode(next)) } }, reenrolStagePath(canonical, commandId, "head"));
          finishDuoRemoval(readHead().head);
        }
        return "changed";
      }, true); } catch (error) { return translate(error); }
    },
  };
}

function duoEnrollment({ canonical, readDuo, locked, publishDuo, assertReenrolAccount, translate }: DuoRecords) {
  return {
    recordDuoEnrollmentName(credentialId: string, scope: DuoEnrollmentScope, name: string): void {
      try { locked(() => {
        const expected = canonicalJsonStringify(DuoEnrollmentScopeSchema.parse(scope)), label = DuoKeyNameSchema.parse(name);
        const { revision, record } = readDuo();
        const row = record.credentials.find(credential => credential.credentialId === credentialId
          && canonicalJsonStringify(credential.scope) === expected);
        if (row === undefined || row.name !== undefined && row.name !== label) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
        if (row.name === label) return;
        publishDuo(revision, { ...record, credentials: record.credentials.map(credential => credential === row ? { ...row, name: label } : credential) },
          reenrolStagePath(canonical, scope.accountId, "duo"));
      }, true); } catch (error) { return translate(error); }
    },
    enrollReenrolDuoCredential(input: DuoStoredCredential): Readonly<{ revision: number }> {
      try { return locked(() => {
        const credential = DuoStoredCredentialSchema.parse(input), { revision, record } = readDuo(true);
        if (credential.state !== "pending" || credential.reenrol !== true
          || record.credentials.some(row => row.credentialId === credential.credentialId)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
        assertReenrolAccount(record, credential.scope.accountId);
        const next = publishDuo(revision, { ...record, credentials: [...record.credentials, credential] }, reenrolStagePath(canonical, credential.scope.accountId, "duo"));
        return { revision: next };
      }, true); } catch (error) { return translate(error); }
    },
  };
}

function duoReservations({ canonical, read, readDuo, locked, publishDuo, assertReenrolAccount, reserveCounter, translate }: DuoRecords) {
  return {
    reserveDuoCounter(credentialId: string, requestId: string, at?: string): Readonly<{ count: number; revision: number }> {
      try { return locked(() => {
        if (requestId.length === 0) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
        const record = read("duo"), document = DuoCredentialRecordSchema.parse(record?.value);
        const credential = document.credentials.find(candidate => candidate.credentialId === credentialId && candidate.state === "ready");
        if (credential === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
        return reserveCounter(credential, requestId, undefined, at);
      }); } catch (error) { return translate(error); }
    },
    reserveStagedDuoCounter(credentialId: string, requestId: string, scope: DuoEnrollmentScope): Readonly<{ count: number; revision: number }> {
      try { return locked(() => {
        if (requestId.length === 0) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
        const expected = canonicalJsonStringify(DuoEnrollmentScopeSchema.parse(scope)), { record } = readDuo();
        const credential = record.credentials.find(candidate => candidate.credentialId === credentialId && candidate.state === "staged"
          && canonicalJsonStringify(candidate.scope) === expected);
        if (credential === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
        return reserveCounter(credential, requestId, reenrolStagePath(canonical, credential.scope.accountId, "head"));
      }, true); } catch (error) { return translate(error); }
    },
    stageDuoCredential(credentialId: string, scope: DuoEnrollmentScope, provedAt: string): Readonly<{ revision: number }> {
      try { return locked(() => {
        const parsed = DuoEnrollmentScopeSchema.parse(scope), at = z.iso.datetime().parse(provedAt), { revision, record } = readDuo();
        assertReenrolAccount(record, parsed.accountId);
        const pending = record.credentials.find(row => row.credentialId === credentialId);
        if (pending?.state !== "pending" || pending.reenrol !== true || canonicalJsonStringify(pending.scope) !== canonicalJsonStringify(parsed)
          || Date.parse(at) < Date.parse(pending.createdAt) || Date.parse(at) >= Date.parse(pending.scope.expiresAt)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
        const credentials = record.credentials.map(row => row === pending ? { ...pending, state: "staged" as const, reenrol: true as const, provedAt: at } : row);
        return { revision: publishDuo(revision, { ...record, credentials }, reenrolStagePath(canonical, parsed.accountId, "duo")) };
      }, true); } catch (error) { return translate(error); }
    },
  };
}

function duoDiscard({ canonical, read, readHead, locked, retireHead, publishDuo, assertReenrolAccount, translate }: DuoRecords) {
  return {
    discardDuoDraft(accountId: string, validateProtected?: (record: CanonicalCredentialRecord | undefined) => unknown): void {
      try {
        const owner = z.uuid().parse(accountId);
        locked(() => {
          const frame = read("duo");
          if (frame === undefined) {
            assertReenrolAccount({ credentials: [] }, owner, true);
            return;
          }
          const { revision } = frame, { record, platformIds } = readStoredDuoRecord(frame.value), { head, key } = readHead();
          assertReenrolAccount(record, owner, true);
          if (record.credentials.some(row => row.state === "ready" && !platformIds.includes(row.credentialId)
            && head.retired.includes(row.credentialId))) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
          const draft = [...new Set([...record.credentials.filter(row => row.scope.accountId === owner).map(row => row.credentialId), ...platformIds])];
          const kept = { ...record, credentials: record.credentials.filter(row => !draft.includes(row.credentialId)) };
          if (draft.length === 0) return;
          if (!publishable({ ...head, retired: [...head.retired, ...draft] }, kept)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
          retireHead(head, key, draft, reenrolStagePath(canonical, owner, "head"));
          publishDuo(revision, kept, reenrolStagePath(canonical, owner, "duo"));
        }, validateProtected === undefined ? true : { owner, validateProtected });
      } catch (error) { return translate(error); }
    },
  };
}

export function duoSettings(records: DuoRecords) {
  return { ...platformMigration(records), ...duoKeySettings(records), ...duoChanges(records),
    ...duoEnrollment(records), ...duoReservations(records), ...duoDiscard(records) };
}
