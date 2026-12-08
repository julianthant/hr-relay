import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { seedScenarios } from "../../../scripts/seeds/scenarios.js";
import { demoDuo } from "../../../scripts/seeds/seed-profile.js";
import { isDirectExecution } from "../../../scripts/test/scope-files.js";
import { composeDashboardApplication } from "../../../src/backend/app/composition/dashboard/compose.js";
import { backupRegisteredPeopleAtCleanShutdown } from "../../../src/backend/app/composition/shutdown-backup.js";
import { PREVIEW_FOLDER_MARKERS } from "../../../src/backend/app/config/launch-workspace.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createProfileVerifiers } from "../../../src/backend/storage/configuration/verifier-store.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { searchPartitionDay } from "../../../src/models/dashboard/search-calendar.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../../support/fixtures/preflight-seams.js";
export const scenarioProbePath = fileURLToPath(import.meta.url);

const now = new Date("2026-11-24T20:00:00.000Z");

async function readProfile(origin: string, proof: string) {
  const client = createDashboardClient({ baseUrl: origin, async fetchImpl(url, init) {
    const headers = new Headers(init?.headers);
    if (new URL(url).pathname === "/api/v1/profile/resume") headers.set("x-relay-resume", proof);
    return fetch(url, { ...init, headers });
  } });
  if ((await client.resumeProfile()).state !== "active") throw new Error("scenario profile did not resume");
  const day = await client.dashboardDay(searchPartitionDay(now));
  const workbooks = await client.workbookCatalog();
  assert.ok(client.assistantHistory !== undefined && client.assistantConversation !== undefined);
  const { selectedId } = await client.assistantHistory();
  const messages = selectedId === null ? [] : (await client.assistantConversation(selectedId)).messages;
  const notices = await client.notificationSnapshot();
  const environment = await client.environment();
  return { rows: day.queueSurfaces, workbooks, messages, notices, environment };
}

async function readDashboard(directory: string) {
  const clock = manualClock(now);
  const lifetime = await acquireRuntimeLifetimeLock(0);
  try {
    const machine = acquireEntrypointAdmission(directory, "exclusive", lifetime);
    try {
      const { activeProfileId: profileId, installationId, sessionGeneration: epoch, profiles } = machine.readProfileRegistry();
      if (profiles.length !== 1 || profileId === null) throw new Error("scenario did not complete sign-up");
      let backupMs = 0;
      const app = await composeDashboardApplication({ admission: machine, lifetimeLock: lifetime, isolation: rebuildRuntimeIsolation,
        backendPortOverride: 0, frontendPortOverride: 0, env: {}, clock, loopDelay: false,
        preflightRunnerFactory: healthyRuntimePreflightRunners, onboardingDuo: demoDuo,
        shutdownBackup: async (workspace, lock, backupClock) => {
          const start = performance.now();
          process.stdout.write(`scenario backup started at ${Math.round(start)}ms\n`);
          try { await backupRegisteredPeopleAtCleanShutdown(workspace, lock, backupClock); }
          finally { backupMs = Math.round(performance.now() - start); }
        },
        workerProcess: { spawn() { throw new Error("scenario tried to start a worker"); } } });
      try {
        const origin = `http://127.0.0.1:${String(app.port)}`;
        const proof = createProfileVerifiers(machine.stateRoot).issueResumeProof({ installationId, profileId, epoch, origin });
        return await readProfile(origin, proof);
      } finally {
        const start = performance.now();
        process.stdout.write(`scenario shutdown started at ${Math.round(start)}ms\n`);
        await app.stop();
        process.stdout.write(`scenario shutdown took ${Math.round(performance.now() - start)}ms including ${backupMs}ms for backup\n`);
      }
    } finally { machine.release(); }
  } finally { await lifetime.close(); }
}

if (isDirectExecution(import.meta.url)) {
  const [name, directory] = process.argv.slice(2);
  const seed = Object.entries(seedScenarios).find(([key]) => key === name)?.[1];
  if (seed === undefined || directory === undefined) throw new Error("scenario probe requires a scenario and directory");
  await seed(name, directory, now);
  const marker = readFileSync(join(directory, PREVIEW_FOLDER_MARKERS.store), "utf8");
  const { rows, workbooks, messages, notices, environment } = await readDashboard(directory);
  process.stdout.write(`scenario-result ${JSON.stringify({
    rows: rows.map(({ runId, workflowId, status, displayName }) => ({ runId, workflowId, status, displayName })),
    workbooks: workbooks.map(book => book.name),
    messageKinds: messages.map(row => row.kind),
    notices, marker, environment,
  })}\n`);
}
