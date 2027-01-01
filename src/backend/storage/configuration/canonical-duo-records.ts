import { nextSignCount } from "../../../../fast-duo/src/sign-count.js";
import { DuoCredentialRecordSchema, type DuoCredentialRecord, type DuoStoredCredential } from "../../../models/config/duo-credential-store.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { validateDuoKeyPair } from "./duo-signing.js";
import { Counter, ActiveHeadBody, type Head } from "./canonical-credential-format.js";
import { encode, digest, increment, headMac } from "./canonical-credential-crypto.js";
import { reenrolStagePath } from "./canonical-credential-paths.js";
import type { CredentialWrites } from "./canonical-credential-writes.js";
import { CanonicalCredentialError } from "./canonical-credential-errors.js";

export function publishable(head: Head, value: DuoCredentialRecord): boolean {
  const next = DuoCredentialRecordSchema.parse(value);
  for (const credential of next.credentials) validateDuoKeyPair(credential.privateKeyPkcs8, credential.publicKeySpki);
  return !next.credentials.some(credential => head.retired.includes(credential.credentialId));
}
export function removalRecord(record: DuoCredentialRecord, removal: Pick<NonNullable<Head["duoRemoval"]>, "credentialId" | "receipt">): DuoCredentialRecord {
  return DuoCredentialRecordSchema.parse({ ...record, credentials: record.credentials.filter(row => row.credentialId !== removal.credentialId),
    keyChanges: [...(record.keyChanges ?? []), removal.receipt] });
}

function duoPersistence({ read, readHead, admission, headPath, publish, publishRecord }: CredentialWrites) {
  function readDuo(allowInitial = false): Readonly<{ revision: number; record: DuoCredentialRecord }> {
    const frame = read("duo");
    if (frame === undefined && allowInitial) return { revision: 0, record: { credentials: [] } };
    if (frame === undefined) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
    return { revision: frame.revision, record: DuoCredentialRecordSchema.parse(frame.value) };
  }
  function assertReenrolAccount(record: DuoCredentialRecord, accountId: string, discard = false) {
    const ready = record.credentials.filter(row => row.state === "ready");
    if (ready.some(row => row.scope.accountId === accountId)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
    if (ready.length > 0) return undefined;
    if (record.keyChanges?.some(change => change.kind === "remove")) {
      admission.assertProfileRuntime();
      return undefined;
    }
    return firstEnrollment(record, accountId, discard);
  }
  function firstEnrollment(record: DuoCredentialRecord, accountId: string, discard: boolean) {
    const operation = admission.machine.firstDuoOperation(accountId);
    if (!operation?.first || operation.commit || discard !== (operation.abort !== undefined) || record.keyChanges?.length
      || record.credentials.some(row => row.scope.accountId !== accountId)
      || !discard && read("protected")?.revision !== operation.first.protectedRevision) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
    return { binding: operation.first, draft: operation.draft };
  }
  function publishHead(head: Head, key: Buffer, changes: Readonly<Partial<Pick<Head, "counters" | "retired" | "duoRemoval">>>, stage?: string): number {
    const { mac: _mac, ...priorBody } = head;
    const body = ActiveHeadBody.parse({ ...priorBody, ...changes, revision: increment(head.revision) });
    publish(headPath, encode({ ...body, mac: headMac(body, key) }), undefined, stage);
    return body.revision;
  }
  function retireHead(head: Head, key: Buffer, ids: readonly string[], stage?: string): void {
    if (ids.every(id => head.retired.includes(id)) && !head.counters.some(counter => ids.includes(counter.credentialId))) return;
    publishHead(head, key, { retired: [...head.retired, ...ids.filter(id => !head.retired.includes(id))],
      counters: head.counters.filter(counter => !ids.includes(counter.credentialId)) }, stage);
  }
  function publishDuo(expectedRevision: number, value: DuoCredentialRecord, stage?: string): number {
    if ((read("duo")?.revision ?? 0) !== expectedRevision) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
    const { head, key } = readHead(), next = DuoCredentialRecordSchema.parse(value);
    if (!publishable(head, next)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
    return publishRecord("duo", { head, key }, deepFreeze({ revision: increment(expectedRevision), value: next }), stage).revision;
  }
  return { readDuo, assertReenrolAccount, publishHead, retireHead, publishDuo };
}

function counterLastUsedAt(prior: Head["counters"][number] | undefined, at: string | undefined) {
  return at === undefined || prior?.lastUsedAt !== undefined && prior.lastUsedAt > at ? prior?.lastUsedAt : at;
}

export function duoRecords(writes: CredentialWrites) {
  const persistence = duoPersistence(writes);
  const { readDuo, publishHead, publishDuo } = persistence, { canonical, clock, readHead } = writes;
  function finishDuoRemoval(head: Head): void {
    const removal = head.duoRemoval;
    if (removal === undefined) return;
    const { revision, record } = readDuo();
    const receipt = record.keyChanges?.find(change => change.commandId === removal.receipt.commandId);
    const row = record.credentials.find(credential => credential.credentialId === removal.credentialId);
    if (row === undefined && canonicalJsonStringify(receipt ?? null) === canonicalJsonStringify(removal.receipt)) return;
    if (revision !== removal.receipt.expectedRevision || row?.state !== "ready" || receipt !== undefined) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
    const next = removalRecord(record, removal);
    if (digest(encode(next)) !== removal.nextDigest) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN");
    publishDuo(revision, next, reenrolStagePath(canonical, removal.receipt.commandId, "duo"));
  }
  function reserveCounter(credential: DuoStoredCredential, requestId: string, stage?: string, at?: string): Readonly<{ count: number; revision: number }> {
    validateDuoKeyPair(credential.privateKeyPkcs8, credential.publicKeySpki);
    const { head, key } = readHead(), credentialId = credential.credentialId;
    if (head.retired.includes(credentialId)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const prior = head.counters.find(counter => counter.credentialId === credentialId);
    if (prior !== undefined && prior.publicKeySpki !== credential.publicKeySpki) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const existing = prior?.requests.find(request => request.requestId === requestId);
    if (existing !== undefined) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
    const count = nextSignCount(prior?.count ?? 0, clock.nowMs() / 1000);
    const lastUsedAt = counterLastUsedAt(prior, at);
    const counter = Counter.parse({ credentialId, publicKeySpki: credential.publicKeySpki, count, ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
      requests: [...(prior?.requests ?? []), { requestId, count }] });
    const revision = publishHead(head, key, { counters: [...head.counters.filter(candidate => candidate.credentialId !== credentialId), counter] }, stage);
    return { count, revision };
  }
  return { ...writes, ...persistence, finishDuoRemoval, reserveCounter };
}

export type DuoRecords = ReturnType<typeof duoRecords>;
