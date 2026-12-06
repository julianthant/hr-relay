import { seedScenarios } from "../../../../../scripts/seeds/scenarios.js";
import { demoDuo } from "../../../../../scripts/seeds/seed-profile.js";
import { isDirectExecution } from "../../../../../scripts/test/scope-files.js";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { createProfileVerifiers } from "../../../../../src/backend/storage/configuration/verifier-store.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../../../fixtures/preflight-seams.js";
import { SCENARIO_READY_PREFIX } from "./scenario-server.js";
import { SEEDED_AT } from "./seeded-identity.js";

async function warmReadLanes(origin: string, proof: string): Promise<string> {
  const resumed = await fetch(`${origin}/api/v1/profile/resume`, { method: "POST", body: "{}",
    headers: { origin, "content-type": "application/json", "x-relay-resume": proof } });
  const session = resumed.headers.get("x-relay-session"), successor = resumed.headers.get("x-relay-resume");
  if (!resumed.ok || session === null || successor === null) throw new Error(`scenario-host-resume-refused: ${String(resumed.status)}`);
  const bootstrap = await fetch(`${origin}/api/v1/bootstrap`, { headers: { "x-relay-session": session } });
  if (!bootstrap.ok) throw new Error(`scenario-host-bootstrap-refused: ${String(bootstrap.status)}`);
  return successor;
}

async function hostScenario(name: string, directory: string): Promise<void> {
  const seed = Object.entries(seedScenarios).find(([key]) => key === name)?.[1];
  if (seed === undefined) throw new Error(`scenario-host-unknown-scenario: ${name}`);
  await seed(name, directory, SEEDED_AT);
  const lifetime = await acquireRuntimeLifetimeLock(0);
  const machine = acquireEntrypointAdmission(directory, "exclusive", lifetime);
  const { activeProfileId: profileId, installationId, sessionGeneration: epoch } = machine.readProfileRegistry();
  if (profileId === null) throw new Error("scenario-host-sign-up-incomplete");
  const app = await composeDashboardApplication({ admission: machine, lifetimeLock: lifetime, isolation: rebuildRuntimeIsolation,
    backendPortOverride: 0, frontendPortOverride: 0, frontend: "built-bundle", env: {}, clock: manualClock(SEEDED_AT), loopDelay: false,
    preflightRunnerFactory: healthyRuntimePreflightRunners, onboardingDuo: demoDuo,
    workerProcess: { spawn() { throw new Error("scenario-host-worker-start-refused"); } } });
  const origin = `http://127.0.0.1:${String(app.port)}`;
  const issued = createProfileVerifiers(machine.stateRoot).issueResumeProof({ installationId, profileId, epoch, origin });
  const proof = await warmReadLanes(origin, issued);
  process.stdout.write(`${SCENARIO_READY_PREFIX}${JSON.stringify({ port: app.port, proof })}\n`);
  process.stdin.resume();
  await new Promise<void>(done => { process.stdin.once("end", done); process.once("SIGTERM", done); });
  try { await app.stop(); } finally { machine.release(); await lifetime.close(); }
}

if (isDirectExecution(import.meta.url)) {
  const [name, directory] = process.argv.slice(2);
  if (name === undefined || directory === undefined) throw new Error("scenario-host-arguments: expected a scenario and a store directory");
  await hostScenario(name, directory);
}
