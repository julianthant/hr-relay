import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { AuthorityBackupService, parseBackupManifestFile, type AuthorityBackupSource } from "../sqlite/backup-service.js";
import { backupThreadIdle, copyAuthorityOffThread } from "../sqlite/backup-inspection-worker.js";
import type { AuthorityBackupManifest } from "../sqlite/recovery-contracts.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { StorageMaintenanceCustodyUnavailableError } from "./custody-availability.js";
import {
  assertWindowsCopies, assertWindowsMembership, backupBytesMatch, ManifestSuffix, proofs, removeBackupFiles, retire,
  type FileProof, type SessionPlan,
} from "./session-backup-retirement.js";

export const SESSION_BACKUP_INTERVAL_MS = 60 * 60_000;
const CHECK_INTERVAL_MS = 60_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;
const SessionManifest = /^authority-g\d+-\d+-[0-9a-f-]{36}\.session\.sqlite\.manifest\.json$/u;
const SessionBackupFile = /^authority-g\d+-\d+-[0-9a-f-]{36}\.session\.sqlite$/u;

export type SessionBackupCheck = "taken" | "recent" | "unchanged" | "failed" | "stopped" | "unavailable";

type DebugEvents = { emit(input: unknown): unknown };

export type SessionBackups = Readonly<{
  check(): Promise<SessionBackupCheck>;
  start(debugEvents: DebugEvents): void;
  hasUnquiescedWork(): boolean;
  requestCancellation(): void;
  awaitCancellation(): Promise<void>;
}>;

type VerifiedManifest = Readonly<{ name: string; createdAt: string; authorityGeneration: number }>;

function isCustodyUnavailable(error: unknown): boolean {
  if (error instanceof StorageMaintenanceCustodyUnavailableError) return true;
  return error instanceof AggregateError && error.errors.some(isCustodyUnavailable);
}

function readManifest(path: string): { state: "valid"; manifest: AuthorityBackupManifest } | { state: "invalid" } {
  try { return { state: "valid", manifest: parseBackupManifestFile(path) }; }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError || (error instanceof Error && error.message === "backup-profile-binding-required")) {
      return { state: "invalid" };
    }
    throw error;
  }
}

type BackupContext = { admission: RuntimeAdmission; database: AuthorityDatabase; clock: Clock; directory: string; controller: AbortController };
type BackupState = {
  stopped: boolean;
  timer?: NodeJS.Timeout;
  debugEvents?: DebugEvents;
  inFlight?: Promise<SessionBackupCheck>;
  lingeringThread: boolean;
  lastFailureMonotonicMs?: number;
  closureFailure?: { error: unknown };
};
function collectOrphans(directory: string, listed: string[], retired: FileProof[]) {
  const suffix = process.platform === "win32" ? /(?:\.(?:timeline|dashboard)\.db(?:-wal|-shm|-journal)?|-wal|-shm|-journal)$/iu
    : /\.(?:timeline|dashboard)\.db(?:-wal|-shm|-journal)?$/u;
  const sessionNames = new Set(listed.map(entry => entry.replace(suffix, "")));
  for (const name of [...sessionNames].filter(entry => SessionBackupFile.test(entry) && !listed.includes(`${entry}${ManifestSuffix}`))) {
    if (process.platform === "win32") throw new Error("session-backup-orphan");
    const path = join(directory, name), orphan = proofs(path);
    if (orphan[0].identity === "missing") retired.push(...orphan);
  }
}

function isBoundManifest(name: string, manifest: AuthorityBackupManifest, admission: RuntimeAdmission, sourceIdentity: string) {
  const binding = admission.profileBinding;
  return name === manifest.backupFileName + ManifestSuffix && manifest.installationId === binding.installationId
    && manifest.profileId === binding.profileId && manifest.sourceDatabaseIdentity === sourceIdentity;
}

function candidatesFor({ admission, directory, clock }: BackupContext, only: RegExp | undefined, forRetirement: boolean) {
  const sourceIdentity = AuthorityDatabase.stopped.sourceDatabaseIdentity(admission.upgrade.authorityBackupExpectedSource()), listed = readdirSync(directory);
  const nowMs = clock.nowMs(), retired: FileProof[] = [];
  const candidates: Array<VerifiedManifest & { pair: FileProof[]; backup: AuthorityBackupManifest }> = [];
  for (const name of listed.filter(entry => entry.endsWith(ManifestSuffix) && (only === undefined || only.test(entry)))) {
    const manifestPath = join(directory, name), pair = proofs(manifestPath.slice(0, -ManifestSuffix.length));
    const parsed = readManifest(manifestPath);
    if (parsed.state === "invalid") {
      if (process.platform === "win32") throw new Error("session-backup-manifest-invalid");
      retired.push(...pair);
      continue;
    }
    const { manifest } = parsed;
    assertWindowsMembership(pair, manifest);
    if (!isBoundManifest(name, manifest, admission, sourceIdentity)) {
      if (process.platform === "win32") throw new Error("session-backup-manifest-foreign");
      retired.push(...pair);
      continue;
    }
    if (Date.parse(manifest.createdAt) > nowMs) continue;
    candidates.push({ name, createdAt: manifest.createdAt, authorityGeneration: manifest.authorityGeneration, pair, backup: manifest });
  }
  if (forRetirement) collectOrphans(directory, listed, retired);
  candidates.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.name.localeCompare(left.name));
  return { candidates, retired };
}

function classifier(context: BackupContext) {
  const { directory } = context;
  const passed = new Map<string, string>();

  return async (only?: RegExp, forRetirement = false): Promise<SessionPlan & { newest: VerifiedManifest | undefined }> => {
    if (!existsSync(directory)) return { newest: undefined, keep: [], retire: [] };
    const { candidates, retired } = candidatesFor(context, only, forRetirement);
    let newest: VerifiedManifest | undefined, keep: FileProof[] = [];
    for (const candidate of candidates) {
      const [manifest, backup] = candidate.pair, identity = candidate.pair.map(proof => proof.identity).join("|");
      const cached = passed.get(manifest.path) === identity;
      if (!cached) passed.delete(manifest.path);
      const matches = cached || await backupBytesMatch(backup.path, candidate.backup);
      assertWindowsCopies(candidate.pair);
      if (!matches) {
        if (process.platform === "win32") throw new Error("session-backup-bytes-unproved");
        retired.push(...candidate.pair);
        continue;
      }
      if (!cached) passed.set(manifest.path, identity);
      if (newest === undefined) { newest = { name: candidate.name, createdAt: candidate.createdAt, authorityGeneration: candidate.authorityGeneration }; keep = candidate.pair; }
      else retired.push(...candidate.pair);
      if (!forRetirement) break;
    }
    return { newest, keep, retire: retired };
  };
}

function backupTaker(context: BackupContext, state: BackupState) {
  const { admission, database, clock, directory, controller } = context;
  const authorityPath = join(admission.stateRoot, "state.db");
  const source = (copies: string[]): AuthorityBackupSource => {
    let snapshotMeta = database.getMeta();
    return {
      getMeta: () => snapshotMeta,
      getSourceDatabaseIdentity: () => database.backup.getSourceDatabaseIdentity(),
      async onlineBackupTo(destination: string): Promise<number> {
        snapshotMeta = database.getMeta();
        copies.push(destination);
        await copyAuthorityOffThread(admission, authorityPath, destination, { signal: controller.signal });
        return statSync(destination).size;
      },
    };
  };

  return async (previous: SessionPlan): Promise<SessionBackupCheck> => {
    const copies: string[] = [];
    let closureUnproved = false;
    try {
      const service = new AuthorityBackupService(admission, source(copies), { directory, purpose: "in-session" }, clock, controller.signal);
      const result = await service.request({ trigger: "interval", requiredGeneration: database.getMeta().authorityGeneration });
      const fresh = result.manifests.at(-1);
      if (fresh === undefined) throw new Error("session-backup-result-missing");
      if (fresh.manifestVersion !== 4) throw new Error("session-backup-fresh-unproved");
      const freshPath = join(directory, fresh.backupFileName), keep = proofs(freshPath);
      assertWindowsMembership(keep, fresh);
      const written = readManifest(`${freshPath}${ManifestSuffix}`);
      if (written.state === "invalid" || canonicalJsonStringify(written.manifest) !== canonicalJsonStringify(fresh) || !await backupBytesMatch(freshPath, written.manifest)) throw new Error("session-backup-fresh-unproved");
      retire(admission, directory, { keep, retire: [...previous.keep, ...previous.retire] });
      return "taken";
    } catch (error) {
      closureUnproved = hasUnprovedSourceClosure(error);
      throw error;
    } finally {
      state.lingeringThread = true;
      const idle = backupThreadIdle();
      void idle.then(() => {
        state.lingeringThread = false;
        if (controller.signal.aborted && !closureUnproved && state.closureFailure === undefined) for (const copy of copies) { try { removeBackupFiles(copy); } catch { continue; } }
      });
    }
  };
}

function decision(context: BackupContext, state: BackupState) {
  const { admission, directory, database, clock } = context;
  const classify = classifier(context), take = backupTaker(context, state);
  return async (): Promise<SessionBackupCheck> => {
    if (state.closureFailure !== undefined) return "failed";
    if (state.stopped) return "stopped";
    const session = await classify(SessionManifest, true);
    const { newest, keep } = await classify();
    const settled = (outcome: SessionBackupCheck): SessionBackupCheck => {
      if (session.newest !== undefined) {
        const retained = process.platform === "win32" && session.newest.name !== newest?.name ? [...session.keep, ...keep] : session.keep;
        retire(admission, directory, { keep: retained, retire: session.retire });
      }
      assertWindowsCopies(keep);
      return outcome;
    };
    if (newest !== undefined) {
      if (clock.nowMs() - Date.parse(newest.createdAt) <= SESSION_BACKUP_INTERVAL_MS) return settled("recent");
      if (newest.authorityGeneration === database.getMeta().authorityGeneration) return settled("unchanged");
    }
    if (state.lastFailureMonotonicMs !== undefined && clock.monotonicMs() - state.lastFailureMonotonicMs < RETRY_AFTER_FAILURE_MS) return "failed";
    return take(session);
  };
}

function failureHandler({ admission, clock, controller }: BackupContext, state: BackupState, stopScheduler: () => void) {
  const report = (): void => {
    try { state.debugEvents?.emit({ category: "worker", phase: "failed", correlationId: randomUUID(), area: "session-backup", reason: "session-backup-failed" }); }
    catch { return; }
  };

  return (error: unknown): SessionBackupCheck => {
    if (hasUnprovedSourceClosure(error)) {
      state.closureFailure ??= { error };
      stopScheduler();
      try { admission.retainSourceClosure(error); } catch (error) { void error; }
      return "failed";
    }
    if (controller.signal.aborted) return "stopped";
    if (isCustodyUnavailable(error)) { stopScheduler(); return "unavailable"; }
    state.lastFailureMonotonicMs = clock.monotonicMs();
    report();
    return "failed";
  };
}

export function createSessionBackups(input: Readonly<{ admission: RuntimeAdmission; database: AuthorityDatabase; clock: Clock; directory: string }>): SessionBackups {
  const admission = requireRuntimeAdmission(input.admission), { database, clock, directory } = input;
  const controller = new AbortController();
  const state: BackupState = { stopped: false, lingeringThread: false };
  const context = { admission, database, clock, directory, controller };
  const stopScheduler = (): void => {
    state.stopped = true;
    if (state.timer !== undefined) {
      clearInterval(state.timer);
      state.timer = undefined;
    }
  };

  const decide = decision(context, state), settleFailure = failureHandler(context, state, stopScheduler);
  const check = (): Promise<SessionBackupCheck> => {
    if (state.inFlight !== undefined) return state.inFlight;
    const tracked = decide().catch(settleFailure).finally(() => { state.inFlight = undefined; });
    state.inFlight = tracked;
    return tracked;
  };

  return Object.freeze({
    check,
    start(events: DebugEvents): void {
      state.debugEvents = events;
      if (state.stopped || state.timer !== undefined) return;
      state.timer = setInterval(() => void check(), CHECK_INTERVAL_MS);
      state.timer.unref();
    },
    hasUnquiescedWork: () => state.closureFailure !== undefined || state.inFlight !== undefined || state.lingeringThread,
    requestCancellation(): void {
      stopScheduler();
      controller.abort(new DOMException("session backup stopped", "AbortError"));
    },
    async awaitCancellation(): Promise<void> {
      await state.inFlight;
      await backupThreadIdle();
      if (state.closureFailure !== undefined) throw state.closureFailure.error;
    },
  });
}
