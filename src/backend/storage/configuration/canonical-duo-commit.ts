import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { firstDuoProof, type DuoReenrolOperation } from "../../../models/profiles/profile.js";
import { z } from "zod";
import { DuoCredentialRecordSchema, DuoReenrolCommitIntentSchema, type DuoCredentialRecord, type DuoReenrolCommitIntent } from "../../../models/config/duo-credential-store.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import type { Head } from "./canonical-credential-format.js";
import { encode, increment } from "./canonical-credential-crypto.js";
import { reenrolStagePath } from "./canonical-credential-paths.js";
import { publishable, type DuoRecords } from "./canonical-duo-records.js";
import { type CanonicalCredentialRecord, CanonicalCredentialError } from "./canonical-credential-errors.js";

type CommitBody = Omit<DuoReenrolCommitIntent, "mac">;
type Classification = "applied" | "not-applied" | "unprovable";
function committedRecord(record: DuoCredentialRecord, intent: CommitBody): DuoCredentialRecord | undefined {
  const account = record.credentials.filter(row => row.scope.accountId === intent.accountId);
  const ready = record.credentials.filter(row => row.state === "ready");
  if (canonicalJsonStringify(account.map(row => row.credentialId)) !== canonicalJsonStringify(intent.stagedIds)
    || canonicalJsonStringify(ready.map(row => row.credentialId)) !== canonicalJsonStringify(intent.retireIds)
    || account.some(row => row.state !== "staged")) return undefined;
  return DuoCredentialRecordSchema.parse({ ...record, credentials: record.credentials.filter(row => row.state !== "ready").map(row => {
    if (row.state !== "staged" || row.scope.accountId !== intent.accountId) return row;
    const { provedAt, reenrol: _reenrol, ...fields } = row;
    return { ...fields, state: "ready" as const, confirmedAt: provedAt };
  }) });
}
function commitMac(key: Buffer, intent: CommitBody, record: DuoCredentialRecord): string {
  const { commitId, accountId, duoRevision, stagedIds, retireIds } = intent;
  return createHmac("sha256", key).update("relay:duo-reenrol-commit:v1\0")
    .update(encode({ intent: { commitId, accountId, duoRevision, stagedIds, retireIds, ...(intent.first && { first: intent.first }) }, record })).digest("hex");
}
function macMatches(expected: string, actual: string): boolean { return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex")); }
function classifyHead(head: Head, intent: DuoReenrolCommitIntent): Classification {
  const retired = intent.retireIds.filter(id => head.retired.includes(id)).length;
  return retired === 0 ? "not-applied" : retired === intent.retireIds.length ? "applied" : "unprovable";
}

function commitClassifier({ admission, readHead, read }: DuoRecords) {
  function retainClosure(error: unknown): void {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
  }
  function readBoundRecord(intent: DuoReenrolCommitIntent) {
    if (intent.first && read("protected")?.revision !== intent.first.protectedRevision) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
    return read("duo");
  }
  function classifyCommit(intent: DuoReenrolCommitIntent): Readonly<{ head: Classification; record: Classification;
    source?: Readonly<{ head: Head; key: Buffer; next?: DuoCredentialRecord }>; cause?: unknown }> {
    let head: Head, key: Buffer;
    try { ({ head, key } = readHead()); }
    catch (cause) { retainClosure(cause); return { head: "unprovable", record: "unprovable", cause }; }
    const headState = classifyHead(head, intent);
    let frame: CanonicalCredentialRecord | undefined;
    try { frame = readBoundRecord(intent); }
    catch (cause) { retainClosure(cause); return { head: headState, record: "unprovable", source: { head, key }, cause }; }
    const record = frame === undefined ? undefined : DuoCredentialRecordSchema.safeParse(frame.value);
    if (frame === undefined || record?.success !== true) return { head: headState, record: "unprovable", source: { head, key } };
    if (frame.revision === increment(intent.duoRevision) && publishable(head, record.data) && macMatches(intent.mac, commitMac(key, intent, record.data))) {
      return { head: intent.retireIds.length === 0 ? "applied" : headState, record: "applied", source: { head, key } };
    }
    const next = frame.revision === intent.duoRevision ? committedRecord(record.data, intent) : undefined;
    if (next === undefined || !publishable(head, next) || !macMatches(intent.mac, commitMac(key, intent, next))) return { head: headState, record: "unprovable", source: { head, key } };
    return { head: headState, record: "not-applied", source: { head, key, next } };
  }
  return classifyCommit;
}

function convergent(state: Readonly<{ head: Classification; record: Classification }>): boolean {
  return state.record !== "unprovable" && (state.head === "applied" || state.head === "not-applied" && state.record === "not-applied");
}
function firstCommitBinding({ binding, draft }: { binding: NonNullable<DuoReenrolOperation["first"]>; draft: DuoReenrolOperation["draft"] }, record: DuoCredentialRecord) {
  const proof = firstDuoProof(draft), [credential] = record.credentials;
  if (record.credentials.length !== 1 || credential?.credentialId !== proof.credentialId
    || canonicalJsonStringify(credential.scope) !== canonicalJsonStringify(proof.scope)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
  return { ...binding, proofDigest: proof.proofDigest };
}

function prepareCommit({ readHead, readDuo, locked, assertReenrolAccount, translate }: DuoRecords) {
  return {
    prepareDuoReenrolCommit(accountId: string): DuoReenrolCommitIntent {
      try {
        const owner = z.uuid().parse(accountId);
        return locked(() => {
          const { revision, record } = readDuo(), { head, key } = readHead();
          const enrollment = assertReenrolAccount(record, owner);
          const first = enrollment && firstCommitBinding(enrollment, record);
          const intent = { ...(first && { first }), commitId: randomUUID(), accountId: owner, duoRevision: revision,
            stagedIds: record.credentials.filter(row => row.scope.accountId === owner).map(row => row.credentialId),
            retireIds: record.credentials.filter(row => row.state === "ready").map(row => row.credentialId) };
          const next = intent.stagedIds.length === 0 || record.credentials.some(row => head.retired.includes(row.credentialId))
            ? undefined : committedRecord(record, intent);
          if (next === undefined || !publishable({ ...head, retired: [...head.retired, ...intent.retireIds] }, next)) throw new CanonicalCredentialError("CREDENTIAL_CONFLICT");
          return deepFreeze(DuoReenrolCommitIntentSchema.parse({ ...intent, mac: commitMac(key, intent, next) }));
        });
      } catch (error) { return translate(error); }
    },
  };
}

export function duoCommit(records: DuoRecords) {
  const { locked, translate, retireHead, publishDuo, canonical } = records;
  const classifyCommit = commitClassifier(records);
  return {
    ...prepareCommit(records),
    inspectDuoReenrolCommit(input: DuoReenrolCommitIntent): Readonly<{ head: Classification; record: Classification }> {
      try {
        const intent = DuoReenrolCommitIntentSchema.parse(input);
        return locked(() => { const { head, record } = classifyCommit(intent); return { head, record }; }, true);
      } catch (error) { return translate(error); }
    },
    commitDuoReenrol(input: DuoReenrolCommitIntent): Readonly<{ revision: number }> {
      try {
        const intent = DuoReenrolCommitIntentSchema.parse(input);
        return locked(() => {
          const state = classifyCommit(intent);
          if (!convergent(state) || state.source === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN", { cause: state.cause });
          if (state.head === "not-applied") retireHead(state.source.head, state.source.key, intent.retireIds, reenrolStagePath(canonical, intent.commitId, "head"));
          if (state.source.next !== undefined) publishDuo(intent.duoRevision, state.source.next, reenrolStagePath(canonical, intent.commitId, "duo"));
          const settled = classifyCommit(intent);
          if (settled.head !== "applied" || settled.record !== "applied") throw new CanonicalCredentialError("CREDENTIAL_UNCERTAIN", { cause: settled.cause });
          return { revision: increment(intent.duoRevision) };
        }, true);
      } catch (error) { return translate(error); }
    },
  };
}
