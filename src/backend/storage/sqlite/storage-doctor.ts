import { fileStatus, privateFileNumber } from "../file-identity.js";
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import type { Clock } from "../../../rules/time/clock.js";
import { systemClock } from "../../../rules/time/clock.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { withOperationProof } from "../configuration/credential-safe-file.js";
import { observeCredentialPresence } from "../configuration/credential-store.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { AuthorityDatabase } from "./authority-database.js";
import { capturePreservedImages, errnoCode, fingerprintForInspectedImage, readPreservedRecoveryEvidence, readTimelineAuthoritySnapshot, SafeSpanCorpusError, withStateRootWorkingDirectory } from "./authority-doctor-reads.js";
import { verifyBackupManifestAtPath } from "./backup-service.js";
import { createReadonlyAuthoritySnapshot, isAuthoritySourceChanged, withActiveAuthorityObservation, withReadonlyAuthoritySnapshot, type AuthorityImageOwner } from "./readonly-authority-snapshot.js";
import { requireDatabaseSourcePath } from "./recovery-admission.js";
import { ProtectedSettingsInspectionSchema, RestoreCandidateSchema, SpanAuthorityReconciliationSchema, StorageHealthCauseSchema, type RestoreCandidate, StorageAuthorityStateSchema } from "../../../models/storage/storage-status.js";
import { StorageDoctorReportSchema, type AuthorityCopyInspection, type StorageDoctorReport } from "./recovery-contracts.js";
import { validateSamePersonRestoreCandidate } from "./same-person-restore-candidate.js";
import { inspectStorageRecovery, recoveryInspectionOf } from "./storage-recovery-status.js";
import { backupHealthOf } from "../../../rules/storage/backup-health.js";
import { restoreEligibilityOf, type RestoreEligibility, type RestoreEligibilityFacts } from "../../../rules/storage/restore-eligibility.js";
import { inspectAuthorityUpgradeStatus } from "./upgrade-status.js";
import { inspectDoctorOffThread, type AuthorityIdentityRead, type AuthorityReadIdentity, type ReadinessSnapshotRequest } from "./storage-doctor-worker.js";
import { withAdmittedChangePosition } from "./admitted-change-position.js";
import { inspectAuthorityReadIdentityReadOnly, inspectExistingDatabaseReadOnly, inspectSpanRunAuthorityReadOnly, withDirectReaderAdmission } from "./authority-stopped-reads.js";
import { spanAuthorityFold } from "./span-stream-validation.js";
import { foldedCause, spanSourceFailure, authorityIdentityOf, reconcileSpanAuthority, displacedAuthorityProblems, timelineAuthorityCorpus, inspectPreservedDirectory, assertDirectAuthorityName, STORAGE_HEALTH_CAUSE_RULES, storageHealthCauseOf, StorageDoctorObservationChangedError } from "./storage-span-reconciliation.js";
export { STORAGE_HEALTH_CAUSE_RULES, storageHealthCauseOf, StorageDoctorObservationChangedError };

export const StorageDoctorOptionsSchema = z.strictObject({
  stateRootTrustAnchor: z.string().min(1),
  stateRoot: z.string().min(1),
  authorityPath: z.string().min(1),
  backupDirectory: z.string().min(1),
  busyTimeoutMs: z.number().int().positive(),
});

function sameAuthorityIdentity(left: AuthorityReadIdentity, right: AuthorityReadIdentity): boolean {
  return left.authorityGeneration === right.authorityGeneration
    && left.authorityContentFingerprint === right.authorityContentFingerprint;
}

function inspectAuthorityIdentity(read: () => AuthorityReadIdentity): AuthorityIdentityRead {
  try {
    return { state: "available", identity: authorityIdentityOf(read()) };
  } catch (error) { return { state: "unavailable", cause: foldedCause(error, false) }; }
}

function authorityIdentityState(read: AuthorityIdentityRead): string {
  return read.state === "available" ? "available" : read.cause.code;
}

function authorityIdentityChanged(
  initial: AuthorityIdentityRead,
  final: AuthorityIdentityRead,
): Error {
  if (initial.state === "unavailable" && initial.cause.code === "authority-locked"
    || final.state === "unavailable" && final.cause.code === "authority-locked") {
    return new StorageDoctorObservationChangedError({ cause: { initial, final } });
  }
  if (initial.state === "available" && final.state === "available"
    && final.identity.authorityGeneration > initial.identity.authorityGeneration) {
    return new StorageDoctorObservationChangedError({ cause: { initial, final } });
  }
  return new Error(
    `authority changed while the storage doctor awaited external evidence (initial=${authorityIdentityState(initial)}; final=${authorityIdentityState(final)})`,
    { cause: { initial, final } },
  );
}

function sameDoctorObservation(initial: AuthorityIdentityRead, final: AuthorityIdentityRead): boolean {
  if (initial.state === "available" && final.state === "available") return sameAuthorityIdentity(initial.identity, final.identity);
  return initial.state === "unavailable" && final.state === "unavailable"
    && initial.cause.code === final.cause.code && initial.cause.summary === final.cause.summary;
}

function assertDoctorIdentity(initial: AuthorityIdentityRead, final: AuthorityIdentityRead, spanIdentity?: AuthorityReadIdentity) {
  if (!sameDoctorObservation(initial, final)) throw authorityIdentityChanged(initial, final);
  if (spanIdentity === undefined) return;
  if (initial.state === "unavailable") throw new Error("span authority became identifiable after the storage doctor's initial authority read");
  if (!sameAuthorityIdentity(initial.identity, spanIdentity)) {
    throw new Error("span authority snapshot does not match the storage doctor's initial authority identity");
  }
}

export const SpanAuthorityHealthSummarySchema = z.strictObject({
  state: StorageAuthorityStateSchema,
  summary: z.string().min(1),
});
export type SpanAuthorityHealthSummary = z.infer<typeof SpanAuthorityHealthSummarySchema>;

export function summarizeSpanAuthorityReconciliation(input: unknown): SpanAuthorityHealthSummary {
  const reconciliation = SpanAuthorityReconciliationSchema.parse(input);
  if (reconciliation.state === "reconciled") {
    return SpanAuthorityHealthSummarySchema.parse({
      state: "healthy",
      summary: `span/authority identities reconcile (${String(reconciliation.liveRunCount)} current, `
        + `${String(reconciliation.deleted.length)} deleted)`,
    });
  }
  if (reconciliation.state === "degraded") {
    const kinds = [...new Set(reconciliation.problems.map(({ state }) => state))].sort();
    return SpanAuthorityHealthSummarySchema.parse({
      state: "degraded",
      summary: `span/authority reconciliation is degraded (${kinds.join(", ")})`,
    });
  }
  return SpanAuthorityHealthSummarySchema.parse({
    state: "degraded",
    summary: `span/authority reconciliation is unavailable: ${reconciliation.cause.code}`,
  });
}

export function candidateRestoreEligibility(admission: RuntimeAdmission, facts: RestoreEligibilityFacts): RestoreEligibility {
  admission.assertLive();
  return restoreEligibilityOf(facts);
}

type CandidateWithMtime = Readonly<{
  candidate: RestoreCandidate;
  modifiedMs: number;
}>;

async function inspectCandidates(
  admission: RuntimeAdmission,
  directory: string,
  authorityInspection: AuthorityCopyInspection | undefined,
  stateRoot: string,
  clock: Clock,
): Promise<readonly CandidateWithMtime[]> {
  requireDatabaseSourcePath(join(directory, "probe"));
  try { fileStatus(directory); } catch (error) { if (errnoCode(error) === "ENOENT") return []; throw error; }
  const manifestNames = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.name.endsWith(".manifest.json"))
    .map(({ name }) => name)
    .sort();
  const candidates: CandidateWithMtime[] = [];
  for (const manifestFileName of manifestNames) {
    const manifestPath = join(directory, manifestFileName);
    const modifiedMs = Number(fileStatus(manifestPath).mtimeMs);
    try {
      requireDatabaseSourcePath(manifestPath);
      if (join(stateRoot, "state.db") !== join(admission.stateRoot, "state.db")) throw new Error("backup-location-active-path-mismatch");
      const verified = await verifyBackupManifestAtPath(admission, manifestPath);
      const ageMs = clock.nowMs() - Date.parse(verified.manifest.createdAt);
      if (ageMs < 0) throw new Error(`backup manifest ${manifestFileName} was created in the future`);
      const generationGap = authorityInspection === undefined
        ? { state: "unavailable" as const, reason: "live authority generation is unavailable" }
        : {
            state: "known" as const,
            value: Math.max(0, authorityInspection.authorityGeneration - verified.manifest.authorityGeneration),
          };
      const restoreEligibility = candidateRestoreEligibility(admission, { schemaVersion: verified.manifest.schemaVersion,
        authorityAvailable: authorityInspection !== undefined, samePersonValid: () => {
          try {
            validateSamePersonRestoreCandidate({ admission, activeAuthorityPath: join(stateRoot, "state.db"), verifiedBackup: verified });
            return true;
          } catch { return false; }
        } });
      candidates.push({
        modifiedMs,
        candidate: RestoreCandidateSchema.parse({
          state: "verified-compatible",
          selection: "single-database",
          schemaVersion: verified.manifest.schemaVersion,
          restoreEligibility,
          manifestFileName,
          backupFileName: verified.manifest.backupFileName,
          createdAt: verified.manifest.createdAt,
          authorityGeneration: verified.manifest.authorityGeneration,
          ageMs,
          generationGap,
        }),
      });
    } catch {
      candidates.push({
        modifiedMs,
        candidate: RestoreCandidateSchema.parse({
          state: "invalid",
          manifestFileName,
          cause: StorageHealthCauseSchema.parse({
            code: "backup-invalid",
            summary: "The selected backup could not be authenticated as a complete readable recovery source. Check its manifest, identity, databases and retained files.",
          }),
        }),
      });
    }
  }
  return candidates.sort((left, right) => right.modifiedMs - left.modifiedMs);
}

function inspectCredentialPresence(admission: RuntimeAdmission, stateRoot: string, credentials: CredentialStore | undefined) {
  try {
    if (credentials === undefined) throw new Error("credential-presence-owner-required");
    return ProtectedSettingsInspectionSchema.parse({ state: "available", entries: observeCredentialPresence(credentials, admission) });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { admission, credentials } }); }
    return ProtectedSettingsInspectionSchema.parse({ state: "unavailable", cause: {
      code: "authority-unavailable",
      summary: `credentials in ${basename(join(stateRoot, "credentials"))} could not be verified read-only`,
    } });
  }
}

const StorageReadinessReportSchema = StorageDoctorReportSchema.pick({ authority: true, spanAuthority: true, protectedSettings: true, authorityUpgrades: true });
export type StorageReadinessReport = z.infer<typeof StorageReadinessReportSchema>;

function probeDoctorAuthority(read: () => AuthorityCopyInspection) {
  try { return { authorityInspection: read(), authorityCause: undefined }; }
  catch (error) { return { authorityInspection: undefined, authorityCause: foldedCause(error) }; }
}

function readIsolatedSpanCorpus({ path, preserved, busyTimeoutMs }: ReadinessSnapshotRequest, fingerprint?: ReturnType<typeof fingerprintForInspectedImage>) {
  const fold = spanAuthorityFold();
  const timeline = readTimelineAuthoritySnapshot(path, fold.visit, { busyTimeoutMs, includeRecoveryEvidence: preserved !== undefined, ...(fingerprint === undefined ? {} : { fingerprint }) });
  const displaced = preserved === undefined ? [] : displacedAuthorityProblems(timeline.recoveryEvidence, preserved,
    candidate => withReadonlyAuthoritySnapshot(candidate, readPreservedRecoveryEvidence, busyTimeoutMs));
  return { corpus: { ...timeline, roots: fold.roots() }, displaced };
}

export function inspectReadinessSnapshot({ path, preserved, busyTimeoutMs, admitted }: ReadinessSnapshotRequest) {
  return withOperationProof(() => {
    let inspectedImage: string | undefined;
    const { authorityInspection, authorityCause } = probeDoctorAuthority(() => withAdmittedChangePosition(admitted,
      inspectExistingDatabaseReadOnly, path, busyTimeoutMs, false, location => { inspectedImage = location; }));
    const fingerprint = authorityInspection === undefined ? undefined : fingerprintForInspectedImage(inspectedImage, authorityInspection.authorityContentFingerprint);
    const readIdentity = () => inspectAuthorityIdentity(() => inspectAuthorityReadIdentityReadOnly(path, busyTimeoutMs, undefined, fingerprint));
    const initial: AuthorityIdentityRead = authorityInspection === undefined ? readIdentity() : { state: "available", identity: authorityIdentityOf(authorityInspection) };
    const span = reconcileSpanAuthority("state.db", () => readIsolatedSpanCorpus({ path, preserved, busyTimeoutMs }, fingerprint),
      roots => inspectSpanRunAuthorityReadOnly(path, roots, busyTimeoutMs, fingerprint));
    const authority = authorityInspection === undefined ? { state: "degraded", cause: authorityCause } : { state: "healthy", inspection: authorityInspection };
    return { initial, final: readIdentity(), authority, spanAuthority: span.reconciliation, spanIdentity: span.authorityIdentity };
  });
}

function observePreservedImages(options: z.infer<typeof StorageDoctorOptionsSchema>) {
  return withStateRootWorkingDirectory(options.stateRootTrustAnchor, options.stateRoot, () => {
    const authorityName = relative(options.stateRoot, options.authorityPath);
    assertDirectAuthorityName(authorityName);
    const file = fileStatus(authorityName);
    if (!file.isFile() || file.isSymbolicLink()) throw new SafeSpanCorpusError("timeline authority is not a regular no-follow file");
    return { preserved: inspectPreservedDirectory(privateFileNumber(file.size), names => names) };
  }).preserved;
}

async function inspectLiveReadiness(admission: RuntimeAdmission, options: z.infer<typeof StorageDoctorOptionsSchema>,
  context: Readonly<{ clock: Clock; credentials: CredentialStore | undefined; signal?: AbortSignal }>) {
  const { authorityPath, stateRoot, busyTimeoutMs } = options;
  const readImage = () => probeReadinessImage(() => {
    admission.checks.assertReadOnlyAuthorityDatabase(authorityPath);
    if (!existsSync(authorityPath) || statSync(authorityPath).size === 0) throw new Error("authority database state.db is missing or empty");
    return createReadonlyAuthoritySnapshot(authorityPath);
  });
  const source = readImage();
  let preservedImages: Awaited<ReturnType<typeof capturePreservedImages>>, spanFailure: ReturnType<typeof spanSourceFailure> | undefined;
  try { preservedImages = await capturePreservedImages(admission, options, observePreservedImages(options), context.signal); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    context.signal?.throwIfAborted();
    spanFailure = spanSourceFailure(error);
  }
  const report = source.state === "available" ? await readReadinessWorker(admission, {
    path: source.image.path, busyTimeoutMs, preserved: preservedImages?.value.map(image => image.path), admitted: source.image.admitted,
  }, context.signal) : undefined;
  const protectedSettings = inspectCredentialPresence(admission, stateRoot, context.credentials), authorityUpgrades = inspectAuthorityUpgradeStatus(admission, authorityPath, busyTimeoutMs, context.clock);
  requireRuntimeAdmission(admission);
  if (source.state === "available") { admission.checks.assertReadOnlyAuthorityDatabase(authorityPath); source.image.assertUnchanged(); }
  else assertSameUnavailableImage(source.cause, readImage());
  preservedImages?.value.forEach(image => image.assertUnchanged());
  if (spanFailure === undefined) assertSamePreservedDirectory(options, preservedImages?.revision);
  if (report !== undefined) assertDoctorIdentity(report.initial, report.final, report.spanIdentity);
  return StorageReadinessReportSchema.parse({ ...liveReadinessFindings(source, report, spanFailure), protectedSettings, authorityUpgrades });
}

function assertSameUnavailableImage(initial: z.infer<typeof StorageHealthCauseSchema>, final: ReturnType<typeof probeReadinessImage>) {
  if (final.state === "available" || final.cause.code !== initial.code || final.cause.summary !== initial.summary)
    throw new StorageDoctorObservationChangedError({ cause: new Error("authority database availability changed during inspection") });
}

function assertSamePreservedDirectory(options: z.infer<typeof StorageDoctorOptionsSchema>, revision: string | undefined) {
  try { if (observePreservedImages(options)?.revision === revision) return; }
  catch (error) { if (hasUnprovedSourceClosure(error)) throw error; throw new StorageDoctorObservationChangedError({ cause: error }); }
  throw new StorageDoctorObservationChangedError({ cause: new Error("preserved authority directory changed during inspection") });
}

const liveReadinessFindings = (source: ReturnType<typeof probeReadinessImage>, report: Awaited<ReturnType<typeof readReadinessWorker>> | undefined,
  spanFailure: ReturnType<typeof spanSourceFailure> | undefined) => ({
  authority: report?.authority ?? (source.state === "unavailable" ? { state: "degraded" as const, cause: source.cause } : undefined),
  spanAuthority: spanFailure ?? report?.spanAuthority ?? spanSourceFailure(new Error("authority-image-unavailable")),
});

function probeReadinessImage(read: () => ReturnType<typeof createReadonlyAuthoritySnapshot>) {
  try { return { state: "available" as const, image: read() }; }
  catch (error) { return { state: "unavailable" as const, cause: foldedCause(error) }; }
}

async function readReadinessWorker(admission: RuntimeAdmission, request: ReadinessSnapshotRequest, signal?: AbortSignal) {
  const reply = await inspectDoctorOffThread(request, signal);
  if (reply.kind === "result") return reply.evidence;
  if (reply.kind === "changed") throw new StorageDoctorObservationChangedError({ cause: new Error("storage-doctor-worker-observation-changed") });
  throw retainAuthoritySourceClosure([new Error("storage-doctor-worker-closure-unproved")], { admission });
}

export async function doctorAuthorityStorage(admission: RuntimeAdmission, input: unknown, clock?: Clock, credentials?: CredentialStore, owner?: AuthorityImageOwner, readiness?: false): Promise<StorageDoctorReport>;
export async function doctorAuthorityStorage(admission: RuntimeAdmission, input: unknown, clock: Clock | undefined, credentials: CredentialStore | undefined, owner: AuthorityImageOwner | undefined, readiness: true, signal?: AbortSignal): Promise<StorageReadinessReport>;
export async function doctorAuthorityStorage(admission: RuntimeAdmission, input: unknown, clock: Clock = systemClock, credentials?: CredentialStore, owner?: AuthorityImageOwner, readiness = false, signal?: AbortSignal): Promise<StorageDoctorReport | StorageReadinessReport> {
  try {
    const authorityPath = resolve(StorageDoctorOptionsSchema.parse(input).authorityPath);
    return await withActiveAuthorityObservation(authorityPath, owner, () => inspectAuthorityStorage(admission, input, clock, { credentials, readiness, ...(readiness && owner !== undefined ? { offThread: { signal } } : {}) }));
  }
  catch (error) {
    if (isAuthoritySourceChanged(error)) throw new StorageDoctorObservationChangedError({ cause: error });
    throw error;
  }
}

function readStoppedSpanCorpus(admission: RuntimeAdmission, authorityName: string, busyTimeoutMs: number, includeLogDiagnostics: boolean) {
  assertDirectAuthorityName(authorityName);
  const corpus = timelineAuthorityCorpus(admission, authorityName, busyTimeoutMs, { includeRecoveryEvidence: existsSync(join("backups", "suspects")), includeLogDiagnostics });
  const displaced = inspectPreservedDirectory(corpus.databaseBytes, names => displacedAuthorityProblems(corpus.recoveryEvidence, names,
    name => AuthorityDatabase.stopped.inspectPreservedRecoveryEvidenceReadOnly(admission, name, busyTimeoutMs)))?.value ?? [];
  return { corpus, displaced };
}

function readStoppedSpanAuthority(admission: RuntimeAdmission, options: z.infer<typeof StorageDoctorOptionsSchema>, includeLogDiagnostics: boolean) {
  const { authorityPath, stateRoot, stateRootTrustAnchor, busyTimeoutMs } = options;
  return reconcileSpanAuthority(authorityPath, () => withStateRootWorkingDirectory(stateRootTrustAnchor, stateRoot,
    () => readStoppedSpanCorpus(admission, relative(stateRoot, authorityPath), busyTimeoutMs, includeLogDiagnostics)),
  roots => AuthorityDatabase.stopped.inspectSpanRunAuthorityReadOnly(admission, authorityPath, roots, busyTimeoutMs));
}

async function inspectAuthorityStorage(admission: RuntimeAdmission, input: unknown, clock: Clock,
  { credentials, readiness, offThread }: Readonly<{ credentials: CredentialStore | undefined; readiness: boolean; offThread?: { signal: AbortSignal | undefined } }>,
): Promise<StorageDoctorReport | StorageReadinessReport> {
  return withOperationProof(async () => {
    requireRuntimeAdmission(admission);
    const options = StorageDoctorOptionsSchema.parse(input);
    const authorityPath = resolve(options.authorityPath);
    const stateRootTrustAnchor = resolve(options.stateRootTrustAnchor);
    const stateRoot = resolve(options.stateRoot);
    const backupDirectory = resolve(options.backupDirectory);
    if (stateRoot !== admission.stateRoot || authorityPath !== join(stateRoot, "state.db")
      || backupDirectory !== join(stateRoot, "backups", "authority")) {
      throw new Error("runtime-admission: storage doctor roots differ from active locator");
    }
    if (offThread !== undefined) return inspectLiveReadiness(admission, { ...options, authorityPath, stateRoot, stateRootTrustAnchor },
      { clock, credentials, ...(offThread.signal === undefined ? {} : { signal: offThread.signal }) }).catch((error: unknown) => withDirectReaderAdmission(admission, () => { throw error; }));
    const sourceDatabaseIdentity = AuthorityDatabase.stopped.sourceDatabaseIdentity(admission.upgrade.authorityBackupExpectedSource());
    const readIdentity = () => inspectAuthorityIdentity(() => AuthorityDatabase.stopped.inspectAuthorityReadIdentityReadOnly(admission, authorityPath, options.busyTimeoutMs));
    const { authorityInspection, authorityCause } = probeDoctorAuthority(() =>
      AuthorityDatabase.stopped.inspectExistingReadOnly(admission, authorityPath, options.busyTimeoutMs, !readiness));
    const initialAuthorityRead: AuthorityIdentityRead = authorityInspection === undefined
      ? readIdentity()
      : { state: "available", identity: authorityIdentityOf(authorityInspection) };

    const initialRecovery = inspectStorageRecovery(admission, sourceDatabaseIdentity);
    let candidates: readonly CandidateWithMtime[] = [];
    let candidateInspectionFailed = false;
    if (!readiness) try {
      candidates = await inspectCandidates(admission,backupDirectory, authorityInspection, stateRoot, clock);
    } catch { candidateInspectionFailed = true; }
    const first = candidates[0];
    const latestVerified = candidates
      .filter((entry): entry is CandidateWithMtime & { candidate: Extract<RestoreCandidate, { state: "verified-compatible" }> } => (
        entry.candidate.state === "verified-compatible"
      ))
      .sort((left, right) => Date.parse(right.candidate.createdAt) - Date.parse(left.candidate.createdAt))[0];

    const backup = backupHealthOf({ inspectionFailed: candidateInspectionFailed, newest: first?.candidate,
      latestVerified: latestVerified?.candidate, manifestCount: candidates.length, directoryName: basename(backupDirectory) });

    const spanAuthorityRead = readStoppedSpanAuthority(admission, { ...options, authorityPath, stateRoot, stateRootTrustAnchor }, !readiness);
    const spanAuthority = spanAuthorityRead.reconciliation;
    const protectedSettings = inspectCredentialPresence(admission, stateRoot, credentials);
    const authorityUpgrades = inspectAuthorityUpgradeStatus(admission, authorityPath, options.busyTimeoutMs, clock);
    const finalAuthorityRead = readIdentity();
    assertDoctorIdentity(initialAuthorityRead, finalAuthorityRead, spanAuthorityRead.authorityIdentity);
    const authority = authorityInspection === undefined
      ? { state: "degraded" as const, cause: authorityCause }
      : { state: "healthy" as const, inspection: authorityInspection };
    if (readiness) return StorageReadinessReportSchema.parse({ authority, spanAuthority, protectedSettings, authorityUpgrades });
    const finalRecovery = inspectStorageRecovery(admission, sourceDatabaseIdentity);
    const recovery = initialRecovery.identity === finalRecovery.identity ? finalRecovery.report
      : recoveryInspectionOf({ inspection: "changed", findings: finalRecovery.report.state === "clear" ? [] : finalRecovery.report.findings });
    return StorageDoctorReportSchema.parse({
      recovery,
      authorityUpgrades,
      kind: "authority-storage-doctor",
      tombstoneOrdinals: spanAuthorityRead.tombstoneOrdinalFindings === undefined
        ? { state: "unavailable", cause: { code: "authority-unavailable", summary: "tombstone ordinals could not be verified in the span authority snapshot" } }
        : { state: "available", findings: spanAuthorityRead.tombstoneOrdinalFindings },
      protectedSettings,
      mode: "read-only",
      checkedAt: clock.now().toISOString(),
      sourceDatabaseIdentity,
      authority,
      counts: authorityInspection === undefined
        ? { state: "unavailable", cause: authorityCause }
        : { state: "available", values: authorityInspection.counts },
      spanAuthority,
      backup,
      restoreCandidates: candidates.map(({ candidate }) => candidate),
    });
  });
}
