import { randomUUID } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PREVIEW_FOLDER_MARKERS, validatePreviewStoreDirectory } from "../../src/backend/app/config/launch-workspace.js";
import { runtimeProfile, useCopySigninFixtureWorkspace } from "../../src/backend/app/config/runtime-isolation.js";
import { createNotificationInbox } from "../../src/backend/runs/notifications/inbox.js";
import { createDuoCredentialStore } from "../../src/backend/storage/configuration/duo-credential-store.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { statDirectory, withOperationProof } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { seedPreviewHistory } from "../../src/backend/storage/maintenance/isolated-history-import.js";
import { hasUnprovedSourceClosure } from "../../src/backend/storage/source-closure.js";
import { systemIdFactory } from "../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID, RunIdSchema } from "../../src/rules/identity/ids.js";
import type { NotificationTriggerEvent } from "../../src/rules/notifications/notification-triggers.js";
import { capturedInstantClock, systemClock } from "../../src/rules/time/clock.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import type { RunExistence } from "../../src/models/config/authority.js";
import type { SeedScenario } from "../../src/models/dashboard/environment.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { isDirectExecution } from "../test/scope-files.js";
import { everydayHistory, seedDemoContent } from "./everyday.js";
import { signUpSeedProfile, withSeedDatabase } from "./seed-profile.js";

type Populate = Parameters<typeof withSeedDatabase>[2];
type Content = Readonly<{
  signedOut?: true;
  populate?(database: Parameters<Populate>[0], seed: Readonly<{ now: Date; profileId: string }>): void;
  history?: typeof everydayHistory;
  afterHistory?(database: Parameters<Populate>[0], seed: Readonly<{ now: Date; profileId: string }>): void;
}>;

function seedScenario(content: Content) {
  return (scenario: string, directory: string, now = systemClock.now()) => seedPreview({ scenario, directory, now }, content);
}

export const seedScenarios = Object.freeze({
  empty: seedScenario({}),
  everyday: seedScenario({ history: everydayHistory, populate: (database, seed) => seedDemoContent(database.authority, seed), afterHistory: seedLiveNotifications }),
  "needs-you": seedScenario({ history: needsYouHistory, populate: seedStorageNotice, afterHistory: (database, seed) => seedLiveNotifications(database, seed, ["run-failed", "write-parked"]) }),
  "signed-out": seedScenario({ signedOut: true }),
} satisfies Record<SeedScenario, unknown>);

function needsYouHistory(now: Date, profileId: string): ReturnType<typeof everydayHistory> {
  const everyday = everydayHistory(now, profileId);
  return { fromDay: everyday.fromDay, build(existing) {
    const plan = everyday.build(existing);
    const runs = plan.runs.filter(row => row.failure !== undefined || row.write !== undefined);
    const sessions = new Set(runs.map(row => row.run.sessionId));
    const parked = runs.find(row => row.write !== undefined);
    if (parked === undefined) throw new Error("preview-needs-you-parked-write-missing");
    const notifications = plan.notifications.flatMap(row => {
      if (row.trigger === "write-parked") return [{ ...row, links: [{ kind: "run" as const, runId: parked.run.envelope.runId }] }];
      return row.trigger === "failed" || row.trigger === "repeating" ? [row] : [];
    });
    return { runs, notifications, batches: plan.batches.filter(batch => sessions.has(batch.sessionId)), sessions: [] };
  } };
}

function seedLiveNotifications(database: Parameters<Populate>[0], { now, profileId }: Readonly<{ now: Date; profileId: string }>,
  kinds: readonly string[] = ["gate-opened", "run-failed", "write-parked", "verified-done"]): void {
  const { runs } = everydayHistory(now, profileId).build([]);
  const runReader: { read(runId: string): RunExistence } = { read(runId) {
    const found = runs.find(row => row.run.envelope.runId === runId);
    return found === undefined ? { state: "absent", runId: RunIdSchema.parse(runId) } : { state: "present", disposition: "live", run: found.run };
  } };
  const inbox = createNotificationInbox({ authority: database, actorId: LOCAL_OPERATOR_ACTOR_ID, runReader,
    ids: systemIdFactory, clock: capturedInstantClock(now.toISOString()) });
  const record = (event: NotificationTriggerEvent) => { if (kinds.includes(event.kind)) inbox.record(event); };
  const day = searchPartitionDay(now);
  const today = runs.filter(row => searchPartitionDay(new Date(row.run.envelope.enqueuedAt)) === day);
  const ref = (row: (typeof runs)[number]) => ({ runId: row.run.envelope.runId, workflowId: row.run.envelope.workflow });
  const waiting = today.find(row => row.run.lifecycle.state === "parked-gate");
  if (waiting !== undefined && waiting.run.lifecycle.state === "parked-gate") record({ kind: "gate-opened", ...ref(waiting), gateId: waiting.run.lifecycle.gateId });
  const failed = today.find(row => row.failure !== undefined);
  if (failed?.failure !== undefined) record({ kind: "run-failed", ...ref(failed), failureId: failed.failure.failureId,
    failureFingerprint: failed.failure.fingerprint, code: failed.failure.code });
  const parked = runs.find(row => row.write !== undefined);
  if (parked?.write !== undefined) record({ kind: "write-parked", ...ref(parked), writeIntentId: parked.write.intent.writeIntentId });
  const done = today.find(row => row.run.lifecycle.state === "terminal" && row.run.lifecycle.outcome === "done");
  if (done !== undefined) record({ kind: "verified-done", ...ref(done) });
}

function clearSeedCeremonyKeys(admission: RuntimeAdmission): void {
  const duo = createDuoCredentialStore(admission);
  for (;;) {
    const snapshot = duo.readSettings();
    const key = snapshot.keys[0];
    if (key === undefined) return;
    if (duo.changeKey({ kind: "remove", commandId: randomUUID(), keyId: key.id, expectedRevision: snapshot.revision }) !== "changed") {
      throw new Error("preview-seed-duo-key-clear-failed");
    }
  }
}

function seedStorageNotice(database: Parameters<Populate>[0], { now }: { now: Date }): void {
  const inbox = createNotificationInbox({ authority: database, actorId: LOCAL_OPERATOR_ACTOR_ID,
    ids: systemIdFactory, clock: capturedInstantClock(now.toISOString()) });
  inbox.record({ kind: "storage-degraded", concern: "integrity-check", state: "failed",
    diagnosticFingerprint: sha256Hex("preview-storage-repair-example") });
}

export async function seedPreview({ scenario, directory, now }: Readonly<{ scenario: string; directory: string; now: Date }>, content: Content): Promise<void> {
  if (runtimeProfile !== "development") throw new Error("preview-seed-requires-development-process");
  validatePreviewStoreDirectory(directory);
  statDirectory(directory, "preview seed store", 0o700);
  if (readdirSync(directory).length !== 0) throw new Error("preview-seed-store-not-empty");
  useCopySigninFixtureWorkspace(directory);
  writeFileSync(join(directory, PREVIEW_FOLDER_MARKERS.store), scenario, { mode: 0o600, flag: "wx" });
  const lifetime = await acquireRuntimeLifetimeLock(0);
  let retain = false;
  try {
    const machine = acquireEntrypointAdmission(directory, "exclusive", lifetime);
    try {
      if (content.signedOut !== true) await seedPersonStore(machine, directory, now, content);
    } finally { machine.release(); }
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    throw error;
  } finally { if (!retain) await lifetime.close(); }
}

async function seedPersonStore(machine: RuntimeAdmission, directory: string, now: Date, content: Content): Promise<void> {
  const profileId = await signUpSeedProfile(machine, now.toISOString());
  const admission = machine.profiles.admitProfile(profileId);
  try {
    const seed = { now, profileId, epoch: machine.readProfileRegistry().sessionGeneration };
    withOperationProof(() => withSeedDatabase(admission, seed, database => content.populate?.(database, seed)));
    if (content.history !== undefined) {
      const history = content.history(now, profileId);
      await withOperationProof(() => seedPreviewHistory(admission, directory, history));
      if (content.afterHistory !== undefined) withOperationProof(() => withSeedDatabase(admission, seed, database => { content.afterHistory?.(database, seed); }));
    }
    withOperationProof(() => { clearSeedCeremonyKeys(admission); });
  } finally { admission.release(); }
}

if (isDirectExecution(import.meta.url)) {
  const [name, directory, ...extra] = process.argv.slice(2);
  const seed = Object.entries(seedScenarios).find(([key]) => key === name)?.[1];
  if (seed === undefined || directory === undefined || extra.length > 0) {
    throw new Error(`preview-seed-arguments: expected a scenario (${Object.keys(seedScenarios).join(", ")}) and a store directory`);
  }
  await seed(name, directory);
}
