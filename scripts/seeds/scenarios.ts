import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SEEDED_FOLDER_MARKERS, validateSeededStoreDirectory } from "../../src/backend/app/config/launch-workspace.js";
import { runtimeProfile, useCopySigninFixtureWorkspace } from "../../src/backend/app/config/runtime-isolation.js";
import { createNotificationInbox } from "../../src/backend/runs/notifications/inbox.js";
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
import { isDirectExecution } from "../test/scope-files.js";
import { everydayHistory, seedDemoContent } from "./everyday.js";
import { seedRosterChoice } from "./everyday-roster-choice.js";
import { openSeedWorkspace, withSeedDatabase } from "./seed-profile.js";

type Populate = Parameters<typeof withSeedDatabase>[2];
type Content = Readonly<{
  signedOut?: true;
  populate?(database: Parameters<Populate>[0], seed: Readonly<{ now: Date; profileId: string }>): void;
  history?: typeof everydayHistory;
  afterHistory?(database: Parameters<Populate>[0], seed: Readonly<{ now: Date; profileId: string; storage: Parameters<typeof seedRosterChoice>[1]["storage"] }>): void;
}>;

function seedScenario(content: () => Content) {
  return (scenario: string, directory: string, now = systemClock.now()) => seedPreview({ scenario, directory, now }, content());
}

export const seedScenarios = Object.freeze({
  empty: seedScenario(() => ({})),
  everyday: seedScenario(() => notificationContent(false)),
  "needs-you": seedScenario(() => notificationContent(true)),
  "signed-out": seedScenario(() => ({ signedOut: true })),
} satisfies Record<SeedScenario, unknown>);

type HistoryPlan = ReturnType<ReturnType<typeof everydayHistory>["build"]>;

function notificationContent(needsYou: boolean): Content {
  let emptyRuns: HistoryPlan["runs"] | undefined;
  return {
    populate: needsYou ? seedStorageNotice : seedDemoContent,
    history(now, profileId) {
      const everyday = everydayHistory(now, profileId);
      return { fromDay: everyday.fromDay, build(existing) {
        const plan = everyday.build(existing);
        emptyRuns = existing.length === 0 ? plan.runs : undefined;
        return needsYou ? needsYouPlan(plan) : plan;
      } };
    },
    afterHistory(database, seed) {
      if (!needsYou) seedRosterChoice(database, seed);
      const runs = emptyRuns ?? everydayHistory(seed.now, seed.profileId).build([]).runs;
      seedLiveNotifications(database, runs, needsYou ? ["run-failed", "write-parked"] : undefined);
    },
  };
}

function needsYouPlan(plan: HistoryPlan): HistoryPlan {
  const runs = plan.runs.filter(row => row.failure !== undefined || row.write !== undefined);
  const sessions = new Set(runs.map(row => row.run.sessionId));
  if (runs.every(row => row.write === undefined)) throw new Error("preview-needs-you-parked-write-missing");
  return { runs, notifications: [], batches: plan.batches.filter(batch => sessions.has(batch.sessionId)), sessions: [], readOnlyWorkflows: plan.readOnlyWorkflows };
}

function seedLiveNotifications(database: Parameters<Populate>[0], runs: HistoryPlan["runs"],
  kinds: readonly string[] = ["gate-opened", "run-failed", "write-parked"]): void {
  const runReader = { read(runId: string): RunExistence {
    const id = RunIdSchema.parse(runId);
    const found = runs.find(row => row.run.envelope.runId === id);
    return found === undefined ? { state: "absent", runId: id } : { state: "present", disposition: "live", run: found.run };
  } };
  const events: { at: string; event: NotificationTriggerEvent }[] = [];
  const today = runs.filter(row => "live" in row);
  const ref = (row: (typeof runs)[number]) => ({ runId: row.run.envelope.runId, workflowId: row.run.envelope.workflow });
  const waiting = today.find(row => row.run.lifecycle.state === "parked-gate");
  if (waiting?.run.lifecycle.state === "parked-gate") {
    events.push({ at: waiting.run.lifecycle.parkedAt, event: { kind: "gate-opened", ...ref(waiting), gateId: waiting.run.lifecycle.gateId } });
  }
  const failed = today.find(row => row.failure !== undefined);
  if (failed?.failure !== undefined) {
    const { failureId, fingerprint, code, occurredAt } = failed.failure;
    events.push({ at: occurredAt, event: { kind: "run-failed", ...ref(failed), failureId, failureFingerprint: fingerprint, code } });
  }
  const parked = runs.find(row => row.write !== undefined);
  if (parked?.write !== undefined) {
    const { writeIntentId, createdAt } = parked.write.intent;
    events.push({ at: createdAt, event: { kind: "write-parked", ...ref(parked), writeIntentId } });
  }
  database.withAuthorityTransaction(() => {
    for (const { at, event } of events.sort((left, right) => left.at.localeCompare(right.at))) {
      if (!kinds.includes(event.kind)) continue;
      createNotificationInbox({ authority: database, actorId: LOCAL_OPERATOR_ACTOR_ID, runReader,
        ids: systemIdFactory, clock: capturedInstantClock(at) }).record(event);
    }
  });
}

function seedStorageNotice(database: Parameters<Populate>[0], { now }: { now: Date }): void {
  const inbox = createNotificationInbox({ authority: database, actorId: LOCAL_OPERATOR_ACTOR_ID,
    ids: systemIdFactory, clock: capturedInstantClock(now.toISOString()) });
  inbox.record({ kind: "storage-degraded", concern: "disk-space", state: "degraded",
    diagnosticFingerprint: sha256Hex("preview-storage-repair-example") });
}

export async function seedPreview({ scenario, directory, now }: Readonly<{ scenario: string; directory: string; now: Date }>, content: Content): Promise<void> {
  if (runtimeProfile !== "development") throw new Error("seed-requires-development-process");
  validateSeededStoreDirectory(directory);
  statDirectory(directory, "seed store", 0o700);
  if (readdirSync(directory).length !== 0) throw new Error("seed-store-not-empty");
  useCopySigninFixtureWorkspace(directory);
  writeFileSync(join(directory, SEEDED_FOLDER_MARKERS.store), scenario, { mode: 0o600, flag: "wx" });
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
  const profileId = openSeedWorkspace(machine, now.toISOString());
  const admission = machine.profiles.admitProfile(profileId);
  try {
    const { stateRoot, artifactRoot } = admission;
    const seed = { now, profileId, epoch: machine.readProfileRegistry().sessionGeneration, storage: { stateRoot, artifactRoot } };
    withOperationProof(() => withSeedDatabase(admission, seed, database => content.populate?.(database, seed)));
    if (content.history !== undefined) {
      const history = content.history(now, profileId);
      await withOperationProof(() => seedPreviewHistory(admission, directory, history));
      if (content.afterHistory !== undefined) withOperationProof(() => withSeedDatabase(admission, seed, database => { content.afterHistory?.(database, seed); }));
    }
  } finally { admission.release(); }
}

if (isDirectExecution(import.meta.url)) {
  const [name, directory, ...extra] = process.argv.slice(2);
  const seed = Object.entries(seedScenarios).find(([key]) => key === name)?.[1];
  if (seed === undefined || directory === undefined || extra.length > 0) {
    throw new Error(`seed-arguments: ${JSON.stringify(name)} requires a registered scenario (${Object.keys(seedScenarios).join(", ")}) and a store directory`);
  }
  await seed(name, directory);
}
