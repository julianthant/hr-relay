import { createHash } from "node:crypto";
import { z } from "zod";
import { ErrorCatalogCodeSchema } from "../../src/models/failures/error-catalog.js";
import { ProfileRegistryDocumentSchema, ProfileRegistryRowSchema, ProfileVerifierDocumentSchema } from "../../src/models/profiles/profile.js";
import { ProfilePasswordChangeRequestSchema, type PublicProfileState } from "../../src/models/profiles/public-profile.js";
import { CommandRejectionCodeSchema } from "../../src/rules/commands/commands.js";

export const CommitSchema = z.string().regex(/^[0-9a-f]{40}$/u);
export const BuildSchema = z.strictObject({ candidate: CommitSchema, checkout: CommitSchema });
export type Build = z.infer<typeof BuildSchema>;
export const RegistrySchema = ProfileRegistryDocumentSchema.extend({ profiles: z.array(ProfileRegistryRowSchema.extend({ relayEmail: z.string().min(1).optional() })) });
type RegistryRow = z.infer<typeof RegistrySchema>["profiles"][number];
export type ProofState = Pick<Extract<PublicProfileState, { state: "active" }>, "state" | "profileId">
  | Pick<Extract<PublicProfileState, { state: "refused" | "error" }>, "state" | "code">
  | Readonly<{ state: "signed-out" | "cancelling" | "onboarding" }>;

export interface Snapshot {
  readonly selected: string | null;
  readonly row: Pick<RegistryRow, "profileId" | "relayEmail">;
  readonly protectedBytes: Buffer;
  readonly verifierBytes: Buffer;
}

export interface InspectedCopy {
  readonly snapshot: Snapshot;
  readonly ucpathUsername: string;
  readonly ucpathPassword: string;
  readonly pairProvesVerifier: boolean;
  readonly loginWrittenLast: boolean;
}

export interface ProofSession {
  resume(): Promise<ProofState>;
  recover(): Promise<{ state: ProofState; password: string }>;
  changeRelayPassword(currentPassword: string, newPassword: string): Promise<void>;
  saveUcpathPassword(password: string): Promise<void>;
  verifyUcpathPassword(password: string): Promise<void>;
}

export type TestPasswords = Readonly<{ relay: string; ucpath: string }>;

export interface UpgradeProofDependencies {
  inspect(profileId?: string): Promise<InspectedCopy>;
  snapshot(profileId?: string): Snapshot;
  withSession(run: (session: ProofSession) => Promise<void>): Promise<void>;
  approveRecovery(): Promise<boolean>;
  testPasswords(): TestPasswords;
}

const RefusalCodeSchema = z.union([ErrorCatalogCodeSchema, CommandRejectionCodeSchema]);
type ProofCode = z.infer<typeof RefusalCodeSchema>
  | "COPY_ADMISSION_UNCONFIRMED" | "COPY_AUTHORITY_CHANGED" | "COPY_DASHBOARD_UNAVAILABLE" | "COPY_NOT_PRISTINE"
  | "COPY_RESTORE_UNCONFIRMED" | "COPY_SESSION_NOT_ISSUED" | "COPY_TARGET_REFUSED" | "COPY_VERIFIER_MISMATCH"
  | "INTERRUPTED_LOGIN_REPAIR_UNCONFIRMED" | "RELAY_CHANGE_UNCONFIRMED" | "UCPATH_SAVE_UNCONFIRMED";

export class ProofRefusal extends Error {
  constructor(readonly code: ProofCode) { super(code); this.name = "ProofRefusal"; }
}

export function requireProof(condition: unknown, code: ProofCode): asserts condition {
  if (!condition) throw new ProofRefusal(code);
}

export const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function snapshotHashes(snapshot: Snapshot) {
  return { protected: digest(snapshot.protectedBytes), verifiers: digest(snapshot.verifierBytes), registryRow: digest(JSON.stringify(snapshot.row)) };
}

function verifierMaterial(snapshot: Snapshot, omitActive = false): string {
  const { profiles } = ProfileVerifierDocumentSchema.parse(JSON.parse(snapshot.verifierBytes.toString("utf8")));
  requireProof(new Set(profiles.map(row => row.profileId)).size === profiles.length && profiles.some(row => row.profileId === snapshot.row.profileId), "COPY_VERIFIER_MISMATCH");
  return JSON.stringify(profiles.filter(row => !omitActive || row.profileId !== snapshot.row.profileId)
    .map(({ profileId, emailKey, salt, passwordVerifier }) => ({ profileId, emailKey, salt, passwordVerifier }))
    .sort((a, b) => a.profileId.localeCompare(b.profileId)));
}

export function refused(state: ProofState): ProofCode | undefined {
  return "code" in state ? ErrorCatalogCodeSchema.parse(state.code) : undefined;
}

function createReceipt(build: Build) {
  return  {
    issue: 464, proof: "4.6(1)", build: BuildSchema.parse(build), outcome: "failed" as "failed" | "passed" | "operator-required",
    interruptedLoginRepaired: false,
    checks: {
      sessionIssued: false, protectedUnchangedOnAdmission: false, verifierRowsUnchangedOnAdmission: false,
      registryGainedRelayEmail: false, protectedUnchangedOnRelayChange: false, verifiersUnchangedOnUcpathSave: false,
      passwordsRestored: false,
    },
    hashes: {} as Partial<Record<"before" | "resumeRefused" | "repaired" | "admitted" | "relayChanged" | "relayRestored" | "ucpathSaved" | "restored", ReturnType<typeof snapshotHashes>>>,
    codes: [] as ProofCode[],
  };
}

interface Proof {
  deps: UpgradeProofDependencies;
  receipt: ReturnType<typeof createReceipt>;
  failureCode: ProofCode;
}

interface Admission extends Proof {
  raw: Snapshot;
  before: InspectedCopy;
  profileId: string;
  originalMaterial: string;
  originalPassword: string;
  repaired?: Snapshot;
}

function verifyAdmission(proof: Admission, state: ProofState, baseline: Snapshot) {
  const { profileId, deps, receipt, originalMaterial, repaired, before } = proof;
  requireProof(state.state === "active" && state.profileId === profileId, refused(state) ?? "COPY_SESSION_NOT_ISSUED");
  const admitted = deps.snapshot(profileId);
  receipt.hashes.admitted = snapshotHashes(admitted);
  const { checks } = receipt;
  checks.sessionIssued = admitted.selected === profileId;
  checks.protectedUnchangedOnAdmission = admitted.protectedBytes.equals(baseline.protectedBytes);
  checks.verifierRowsUnchangedOnAdmission = verifierMaterial(admitted) === originalMaterial;
  checks.registryGainedRelayEmail = admitted.row.relayEmail !== undefined
    && (repaired === undefined ? admitted.row.relayEmail === before.ucpathUsername : admitted.row.relayEmail === repaired.row.relayEmail);
  requireProof(checks.sessionIssued && checks.protectedUnchangedOnAdmission && checks.verifierRowsUnchangedOnAdmission
    && checks.registryGainedRelayEmail, "COPY_ADMISSION_UNCONFIRMED");
  return admitted;
}

async function checkAndChange(proof: Admission, session: ProofSession, state: ProofState, baseline: Snapshot) {
  const admitted = verifyAdmission(proof, state, baseline);
  const { deps, receipt, originalPassword, profileId, originalMaterial } = proof;
  const { checks } = receipt;
  proof.failureCode = "COPY_RESTORE_UNCONFIRMED";
  const passwords = deps.testPasswords();
  requireProof(passwords.relay !== originalPassword && passwords.ucpath !== originalPassword, "COPY_TARGET_REFUSED");
  requireProof(ProfilePasswordChangeRequestSchema.safeParse({ currentPassword: passwords.relay, newPassword: originalPassword }).success,
    "COPY_RESTORE_UNCONFIRMED");
  const otherVerifiers = verifierMaterial(admitted, true);
  proof.failureCode = "RELAY_CHANGE_UNCONFIRMED";
  await session.changeRelayPassword(originalPassword, passwords.relay);
  try {
    const changed = deps.snapshot(profileId);
    receipt.hashes.relayChanged = snapshotHashes(changed);
    checks.protectedUnchangedOnRelayChange = changed.protectedBytes.equals(admitted.protectedBytes);
    requireProof(checks.protectedUnchangedOnRelayChange && verifierMaterial(changed) !== originalMaterial
      && verifierMaterial(changed, true) === otherVerifiers, "RELAY_CHANGE_UNCONFIRMED");
  } finally {
    await session.changeRelayPassword(passwords.relay, originalPassword);
  }
  const relayRestored = deps.snapshot(profileId);
  receipt.hashes.relayRestored = snapshotHashes(relayRestored);
  requireProof(relayRestored.protectedBytes.equals(admitted.protectedBytes)
    && verifierMaterial(relayRestored, true) === otherVerifiers, "COPY_RESTORE_UNCONFIRMED");

  proof.failureCode = "UCPATH_SAVE_UNCONFIRMED";
  await session.saveUcpathPassword(passwords.ucpath);
  try {
    const saved = deps.snapshot(profileId);
    receipt.hashes.ucpathSaved = snapshotHashes(saved);
    checks.verifiersUnchangedOnUcpathSave = saved.verifierBytes.equals(relayRestored.verifierBytes);
    requireProof(checks.verifiersUnchangedOnUcpathSave && !saved.protectedBytes.equals(relayRestored.protectedBytes), "UCPATH_SAVE_UNCONFIRMED");
    await session.verifyUcpathPassword(passwords.ucpath);
  } finally {
    await session.saveUcpathPassword(originalPassword);
  }
  proof.failureCode = "COPY_DASHBOARD_UNAVAILABLE";
}

async function resumeOrRepair(proof: Admission, session: ProofSession) {
  const { before, raw, deps, receipt, profileId, originalMaterial } = proof;
  const state = await session.resume();
  if (state.state === "active") {
    requireProof(before.pairProvesVerifier, "COPY_VERIFIER_MISMATCH");
    await checkAndChange(proof, session, state, raw);
    return;
  }
  const code = refused(state) ?? "COPY_SESSION_NOT_ISSUED";
  receipt.codes.push(code);
  const afterRefusal = deps.snapshot(profileId);
  receipt.hashes.resumeRefused = snapshotHashes(afterRefusal);
  if (code !== "PROFILE_AUTHORITY_UNAVAILABLE" || before.pairProvesVerifier || !before.loginWrittenLast) return;
  requireProof(afterRefusal.row.relayEmail === undefined && afterRefusal.protectedBytes.equals(raw.protectedBytes)
    && verifierMaterial(afterRefusal) === originalMaterial, "COPY_AUTHORITY_CHANGED");
  if (!await deps.approveRecovery()) { receipt.outcome = "operator-required"; return; }
  proof.failureCode = "INTERRUPTED_LOGIN_REPAIR_UNCONFIRMED";
  const recovered = await session.recover();
  const afterRepair = deps.snapshot(profileId);
  receipt.hashes.repaired = snapshotHashes(afterRepair);
  requireProof(recovered.state.state === "active" && recovered.state.profileId === profileId,
    refused(recovered.state) ?? "INTERRUPTED_LOGIN_REPAIR_UNCONFIRMED");
  requireProof(afterRepair.row.relayEmail !== undefined && !afterRepair.protectedBytes.equals(raw.protectedBytes)
    && verifierMaterial(afterRepair) === originalMaterial, "INTERRUPTED_LOGIN_REPAIR_UNCONFIRMED");
  proof.originalPassword = recovered.password;
  proof.repaired = afterRepair;
  proof.failureCode = "COPY_DASHBOARD_UNAVAILABLE";
}

async function proveRestoration(proof: Admission) {
  const { deps, profileId, receipt, repaired, originalPassword, before } = proof;
  if (repaired !== undefined) {
    const recovery = await deps.inspect(profileId);
    requireProof(recovery.pairProvesVerifier && recovery.ucpathPassword === originalPassword
      && recovery.snapshot.protectedBytes.equals(repaired.protectedBytes), "INTERRUPTED_LOGIN_REPAIR_UNCONFIRMED");
    receipt.interruptedLoginRepaired = true;
    const repairedBaseline = repaired;
    await deps.withSession(async session => { await checkAndChange(proof, session, await session.resume(), repairedBaseline); });
  }
  if (!receipt.checks.sessionIssued) return;
  proof.failureCode = "COPY_RESTORE_UNCONFIRMED";
  const restored = await deps.inspect(profileId);
  receipt.hashes.restored = snapshotHashes(restored.snapshot);
  receipt.checks.passwordsRestored = restored.pairProvesVerifier && restored.ucpathPassword === originalPassword
    && restored.ucpathUsername === (repaired?.row.relayEmail ?? before.ucpathUsername)
    && receipt.hashes.restored.verifiers === receipt.hashes.relayRestored?.verifiers;
  requireProof(receipt.checks.passwordsRestored, proof.failureCode);
  receipt.outcome = "passed";
}

export async function runAccountsUpgradeProof(build: Build, deps: UpgradeProofDependencies) {
  const receipt = createReceipt(build);
  let proof: Proof = { deps, receipt, failureCode: "COPY_TARGET_REFUSED" };
  try {
    const raw = deps.snapshot();
    const profileId = raw.row.profileId;
    receipt.hashes.before = snapshotHashes(raw);
    requireProof(raw.selected === profileId && raw.row.relayEmail === undefined, "COPY_NOT_PRISTINE");
    const before = await deps.inspect(profileId);
    const observed = before.snapshot;
    requireProof(observed.selected === raw.selected && JSON.stringify(observed.row) === JSON.stringify(raw.row)
      && observed.protectedBytes.equals(raw.protectedBytes) && observed.verifierBytes.equals(raw.verifierBytes), "COPY_AUTHORITY_CHANGED");
    const originalMaterial = verifierMaterial(raw);
    const admission: Admission = {
      deps, receipt, raw, before, profileId, originalMaterial, originalPassword: before.ucpathPassword,
      failureCode: "COPY_DASHBOARD_UNAVAILABLE",
    };
    proof = admission;
    await deps.withSession(session => resumeOrRepair(admission, session));
    await proveRestoration(admission);
  } catch (error) {
    receipt.outcome = "failed";
    const code = error instanceof ProofRefusal ? error.code : error instanceof Error && "code" in error
      ? RefusalCodeSchema.safeParse(error.code).data ?? proof.failureCode : proof.failureCode;
    if (!receipt.codes.includes(code)) receipt.codes.push(code);
  }
  return receipt;
}
