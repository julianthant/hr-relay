import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DuoCredentialRecordSchema, DuoEnrollmentScopeSchema, DuoStoredCredentialSchema, type DuoCredentialRecord,
  type DuoEnrollmentScope, type DuoKeyChange, type DuoReenrolCommitIntent } from "../../../models/config/duo-credential-store.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { FingerprintSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { parseProtectedRecord, readSettledCredential } from "./credential-store.js";
import { CanonicalCredentialError, CredentialMaintenanceHold, createCanonicalCredentials, type CanonicalCredentialRecord } from "./canonical-credential-store.js";
import { createDuoAssertion, validateDuoKeyPair, DISPOSABLE_PROFILE_CLONE_MARKER, DuoAssertionRequestSchema, DuoSetupRefusal,
  type DuoAssertionRequest, type DuoPublicCredential } from "./duo-signing.js";

export class DuoCredentialError extends Error {
  readonly code: "DUO_CREDENTIAL_BUSY" | "DUO_CREDENTIAL_CONFLICT" | "DUO_CREDENTIAL_UNCERTAIN" | "DUO_CREDENTIAL_UNAVAILABLE";
  constructor(error: CanonicalCredentialError) {
    const code = ({
      CREDENTIAL_BUSY: "DUO_CREDENTIAL_BUSY",
      CREDENTIAL_CONFLICT: "DUO_CREDENTIAL_CONFLICT",
      CREDENTIAL_UNCERTAIN: "DUO_CREDENTIAL_UNCERTAIN",
      CREDENTIAL_UNAVAILABLE: "DUO_CREDENTIAL_UNAVAILABLE",
    } as const)[error.code];
    super(ERROR_CATALOG[code].text, { cause: error });
    this.name = "DuoCredentialError";
    this.code = code;
  }
}

function duoAccess(admission: RuntimeAdmission, clock: Clock = systemClock) {
  const owner = createCanonicalCredentials(admission, { clock });
  const assertSigningAllowed = (): void => {
    const context = admission.readInstallationContext();
    if (context === undefined) throw new DuoSetupRefusal("DUO_SIGNING_SOURCE_REQUIRED");
    if (lstatSync(join(context.workspace, DISPOSABLE_PROFILE_CLONE_MARKER), { throwIfNoEntry: false }) !== undefined) {
      throw new DuoSetupRefusal("DUO_DISPOSABLE_PROFILE_CLONE");
    }
  };
  const settle = <T>(operation: () => T): T => {
    try { return operation(); }
    catch (error) { if (error instanceof CanonicalCredentialError) throw new DuoCredentialError(error); throw error; }
  };
  let platformRowsDropped = false;
  const access = <T>(operation: () => T, mode: "read" | "write" = "write"): T => {
    const run = () => {
      owner.assertCurrent();
      if (!platformRowsDropped) {
        settle(() => owner.dropPlatformDuoCredentials());
        platformRowsDropped = true;
      }
      return operation();
    };
    return settle(() => mode === "read" ? readSettledCredential(run) : run());
  };
  const read = (mode: "read" | "write" = "read"): { revision: number; record: DuoCredentialRecord } => access(() => {
    const frame = owner.readRecord("duo");
    return { revision: frame?.revision ?? 0, record: frame === undefined ? { credentials: [] } : DuoCredentialRecordSchema.parse(frame.value) };
  }, mode);
  const assertScope = (scope: DuoEnrollmentScope): void => {
    DuoEnrollmentScopeSchema.parse(scope);
    if (clock.nowMs() < Date.parse(scope.armedAt) || clock.nowMs() >= Date.parse(scope.expiresAt)) throw new Error("duo-arm-expired");
    const origin = new URL(scope.origin);
    if (scope.rpId !== "duosecurity.com" || origin.hostname !== scope.rpId && !origin.hostname.endsWith(`.${scope.rpId}`)) throw new Error("duo-rp-origin-mismatch");
  };
  const required = (credentialId: string, scope?: DuoEnrollmentScope, mode: "read" | "write" = "write") => {
    if (scope !== undefined) assertScope(scope);
    const credential = read(mode).record.credentials.find(value => value.credentialId === credentialId);
    if (credential === undefined || credential.authenticator === undefined
      || scope !== undefined && canonicalJsonStringify(credential.scope) !== canonicalJsonStringify(scope)) throw new Error("duo-credential-scope-mismatch");
    return { credential, material: { credentialId, privateKeyPkcs8: credential.privateKeyPkcs8, publicKeySpki: credential.publicKeySpki,
      createdAt: credential.createdAt, ...credential.authenticator } };
  };
  const publicCredentials = (): readonly DuoPublicCredential[] => read().record.credentials.filter(value => value.state === "ready").map(value => {
    if (value.authenticator === undefined) throw new Error("duo-authenticator-required");
    return { credentialId: value.credentialId, rpId: "duosecurity.com", ...value.authenticator };
  });
  return { owner, clock, access, settle, read, assertScope, assertSigningAllowed, required, publicCredentials };
}

type DuoAccess = ReturnType<typeof duoAccess>;

function duoSigning({ assertSigningAllowed, access, required, owner, clock, assertScope }: DuoAccess) {
  const signAssertion = (request: DuoAssertionRequest, scope: DuoEnrollmentScope | undefined, state: "ready" | "staged") => {
    assertSigningAllowed();
    return access(() => {
      const parsed = DuoAssertionRequestSchema.parse(request);
      const { credential, material } = required(parsed.credentialId, scope);
      if (credential.state !== state || credential.scope.rpId !== parsed.rpId
        || scope !== undefined && parsed.origin !== scope.origin) throw new Error(`duo-${state}-credential-required`);
      if (state === "staged" && scope === undefined) throw new Error("duo-staged-credential-required");
      const reservation = state === "ready" || scope === undefined ? owner.reserveDuoCounter(parsed.credentialId, parsed.requestId, clock.now().toISOString())
        : owner.reserveStagedDuoCounter(parsed.credentialId, parsed.requestId, scope);
      owner.assertCurrent();
      const result = createDuoAssertion(material, parsed, reservation.count);
      owner.assertCurrent();
      return result;
    });
  };
  return {
    provision(credentialId: string, scope: DuoEnrollmentScope) {
      assertSigningAllowed();
      return required(credentialId, scope, "read").material;
    },
    reserveForAttempt(credentialId: string, requestId: string, scope: DuoEnrollmentScope) {
      assertSigningAllowed();
      z.uuid().parse(requestId);
      if (required(credentialId, scope).credential.state !== "ready") throw new Error("duo-ready-credential-required");
      return access(() => owner.reserveDuoCounter(credentialId, requestId));
    },
    async sign(request: DuoAssertionRequest) { return signAssertion(request, undefined, "ready"); },
    async signForScope(request: DuoAssertionRequest, scope: DuoEnrollmentScope) { return signAssertion(request, scope, "ready"); },
    stage(credentialId: string, scope: DuoEnrollmentScope) {
      assertScope(scope);
      return access(() => owner.stageDuoCredential(credentialId, scope, clock.now().toISOString()));
    },
    async signStagedForScope(request: DuoAssertionRequest, scope: DuoEnrollmentScope) { assertScope(scope); return signAssertion(request, scope, "staged"); },
  };
}

function duoEnrollment({ clock, owner, access, read, assertScope }: DuoAccess) {
  return {
    enroll(input: { credentialId: string; scope: DuoEnrollmentScope; privateKeyPkcs8: string; publicKeySpki: string;
      authenticator?: { userHandle?: string; transport: "usb"; isResidentCredential: boolean }; reenrol?: true }) {
      const credential = DuoStoredCredentialSchema.parse({ ...input, state: "pending", createdAt: clock.now().toISOString() });
      assertScope(credential.scope);
      validateDuoKeyPair(credential.privateKeyPkcs8, credential.publicKeySpki);
      if (credential.state === "pending" && credential.reenrol === true) return access(() => {
        if (read("write").record.credentials.some(row => row.credentialId === credential.credentialId)) throw new Error("duo-credential-id-reused");
        return { credentialId: credential.credentialId, revision: owner.enrollReenrolDuoCredential(credential).revision };
      });
      return access(() => {
        const { revision, record } = read("write");
        if (record.credentials.some(row => row.credentialId === credential.credentialId)) throw new Error("duo-credential-id-reused");
        const next = owner.replaceRecord("duo", revision === 0 ? null : revision, DuoCredentialRecordSchema.parse({ ...record, credentials: [...record.credentials, credential] }));
        return { credentialId: credential.credentialId, revision: next.revision };
      });
    },
    confirm(credentialId: string, scope: DuoEnrollmentScope) {
      assertScope(scope);
      return access(() => {
        const { revision, record } = read("write");
        const pending = record.credentials.find(row => row.credentialId === credentialId);
        if (pending?.state !== "pending" || pending.reenrol === true || canonicalJsonStringify(pending.scope) !== canonicalJsonStringify(scope)) throw new Error("duo-pending-credential-mismatch");
        const credentials = record.credentials.map(row => row === pending ? { ...row, state: "ready", confirmedAt: clock.now().toISOString() } : row);
        return { revision: owner.replaceRecord("duo", revision, DuoCredentialRecordSchema.parse({ ...record, credentials })).revision };
      });
    },
  };
}

function discardRecordedDraft(owner: DuoAccess["owner"], accountId: string): void {
  const refused: { hold?: CredentialMaintenanceHold } = {};
  const validateProtected = (record: CanonicalCredentialRecord | undefined): void => {
    try { parseProtectedRecord(record); }
    catch (error) {
      if (error instanceof CredentialMaintenanceHold) refused.hold = error;
      throw error;
    }
  };
  try { owner.discardDuoDraft(accountId, validateProtected); }
  catch (error) {
    if (refused.hold !== undefined && error instanceof CanonicalCredentialError && error.cause === refused.hold) throw refused.hold;
    throw error;
  }
}

export function createDuoCredentialStore(admission: RuntimeAdmission, clock: Clock = systemClock) {
  const context = duoAccess(admission, clock);
  const { access, assertSigningAllowed, read, publicCredentials, owner, assertScope, settle } = context;
  return Object.freeze({
    assertCurrent() { access(() => undefined, "read"); },
    identity() {
      assertSigningAllowed();
      const credentials = read().record.credentials.filter(value => value.state === "ready").map(({ credentialId, publicKeySpki }) => ({ credentialId, publicKeySpki }))
        .sort((a, b) => a.credentialId.localeCompare(b.credentialId));
      if (credentials.length === 0) throw new DuoSetupRefusal("DUO_READY_CREDENTIAL_REQUIRED");
      return FingerprintSchema.parse(createHash("sha256").update(canonicalJsonStringify(credentials)).digest("hex"));
    },
    credentials: publicCredentials,
    canEnrollFirst() {
      return settle(() => {
        const frame = owner.readRecord("duo");
        if (frame === undefined) return true;
        const record = DuoCredentialRecordSchema.parse(frame.value);
        return record.credentials.length === 0 && !record.keyChanges?.length;
      });
    },
    readSettings() { return access(() => owner.readDuoSettings()); },
    changeKey(change: DuoKeyChange) { return access(() => owner.changeDuoKey(change, clock.now().toISOString())); },
    recordEnrollmentName(credentialId: string, scope: DuoEnrollmentScope, name: string) {
      assertScope(scope);
      access(() => owner.recordDuoEnrollmentName(credentialId, scope, name));
    },
    read() {
      const { revision, record } = read();
      return { state: revision === 0 ? "never-initialized" as const : "registered" as const, revision,
        credentials: record.credentials.map(({ credentialId, state }) => ({ credentialId, state })) };
    },
    readForScope(scope: DuoEnrollmentScope) {
      const parsed = DuoEnrollmentScopeSchema.parse(scope);
      return read().record.credentials.filter(row => canonicalJsonStringify(row.scope) === canonicalJsonStringify(parsed)).map(({ credentialId, state }) => ({ credentialId, state }));
    },
    ...duoEnrollment(context),
    ...duoSigning(context),
    discardDraft(accountId: string, exactStages = false) { settle(() => exactStages ? discardRecordedDraft(owner, accountId) : owner.discardDuoDraft(accountId)); },
    prepareReenrolCommit(accountId: string) { return access(() => owner.prepareDuoReenrolCommit(accountId)); },
    inspectReenrolCommit(intent: DuoReenrolCommitIntent) { return settle(() => owner.inspectDuoReenrolCommit(intent)); },
    commitReenrol(intent: DuoReenrolCommitIntent) { return settle(() => owner.commitDuoReenrol(intent)); },
  });
}
