import { testProcessImport } from "../../compiled-process.js";
import { ownWorkerChild } from "../owned-child.js";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { realWorkerProcessSpawner, type WorkerCliLaunchSpec, type WorkerProcessSpawner } from "../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createNominatimGeocodeAdapter } from "../../../../src/backend/processing/providers/geocode-adapters.js";
import type { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { systemClock, type Clock } from "../../../../src/rules/time/clock.js";
import { scaledMs } from "../../time-scale.js";
import { credentialKeychainTestEnvironment } from "../credential-keychain-fake.js";

export interface RealChildRecord {
  readonly argv: readonly string[];
  readonly pid: number | undefined;
  readonly child: Parameters<typeof ownWorkerChild>[0];
}

export function journeyPreload(fault: string) {
  if (fault === "hire-journey") return ["--import", pathToFileURL(join(import.meta.dirname, "..", "onboarding-journey-preload.ts")).href];
  if (fault === "pay-rule-journey") return ["--import", pathToFileURL(join(import.meta.dirname, "..", "pay-rule-journey-preload.ts")).href];
  return [];
}

export function fixtureWorkerLaunch(lifetime: RuntimeLifetimeLock, barrier = "-", fault = ""): WorkerCliLaunchSpec {
  const preload = journeyPreload(fault);
  return { environment: credentialKeychainTestEnvironment(process.env), command: process.execPath, cwd: process.cwd(),
    prefixArgs: Object.freeze(["--import", testProcessImport(), ...preload, join(process.cwd(), "tests", "support", "processes", "fixture-pool-worker.ts"), String(lifetime.port), barrier]) };
}

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`the proof expected ${what} to exist`);
  return value;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function waitFor(predicate: () => boolean, what: string, diagnostics: () => string, timeoutMs = 20_000): Promise<void> {
  const deadline = systemClock.monotonicMs() + scaledMs(timeoutMs);
  while (!predicate()) {
    if (systemClock.monotonicMs() > deadline) throw new Error(`timed out after ${String(scaledMs(timeoutMs))}ms waiting for ${what}\n${diagnostics()}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

type Cleanup = () => Promise<void> | void;

async function closeWorkers(stops: (() => Promise<void>)[], unresolved: (() => Promise<void>)[]) {
  const failures: unknown[] = [];
  for (let batch = [...unresolved.splice(0), ...stops.splice(0)]; batch.length; batch = stops.splice(0)) {
    const results = await Promise.allSettled(batch.map(stop => stop()));
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") continue;
      failures.push(result.reason);
      unresolved.push(...batch.slice(index, index + 1));
    }
  }
  if (failures.length) throw new AggregateError(failures, "Worker closure unconfirmed");
}

async function drainCleanups(cleanups: Cleanup[], barrier: () => Promise<void>) {
  const errors: unknown[] = [];
  function retain(error: unknown, steps: Cleanup[]): never {
    cleanups.unshift(...steps);
    throw new AggregateError(error === errors.at(-1) ? errors : [...errors, error], "Worker closure unconfirmed", { cause: error });
  }

  const pending = cleanups.splice(0);
  for (let step = pending.pop(); step !== undefined; step = pending.pop()) {
    try { await step(); }
    catch (error) {
      errors.push(error);
      if (step === barrier) retain(error, [...pending, step]);
    }
  }
  try { await barrier(); }
  catch (error) { retain(error, []); }
  return errors;
}

export function createDashboardChildTestWorld(releaseAdmissionFixtures: () => void, releaseAdmissionFixture: (root: string) => void) {
  const PL = WorkflowIdSchema.parse("person-lookup");
  const STUB_CLI_PATH = join(process.cwd(), "tests", "support", "processes", "worker-stub-cli.ts");
  const REPO_ROOT = process.cwd();
  const roots: string[] = [];
  const cleanups: Cleanup[] = [];
  const stops: (() => Promise<void>)[] = [];
  const unresolved: (() => Promise<void>)[] = [];
  const barrier = () => closeWorkers(stops, unresolved);

  let commandSequence = 0;
  function nextCommandId(): string {
    commandSequence += 1;
    const tail = String(commandSequence).padStart(4, "0");
    return `eeeeeeee-${tail}-4000-8000-${tail}00000000`;
  }

  function envelope(clock: Clock, commandId = nextCommandId()) {
    return { commandId, requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", family: "worker-browser" } as const;
  }

  function stubLaunch(lifetime: RuntimeLifetimeLock, mode: "obey" | "ignore-stop" = "obey"): WorkerCliLaunchSpec {
    return { environment: process.env, command: process.execPath,
      prefixArgs: Object.freeze(["--import", testProcessImport(), STUB_CLI_PATH, String(lifetime.port), mode]), cwd: REPO_ROOT };
  }

  function realStubSpawner(records: RealChildRecord[], lifetime: RuntimeLifetimeLock) {
    cleanups.push(barrier);
    const spawn = realWorkerProcessSpawner(lifetime, createNominatimGeocodeAdapter({ clock: systemClock }));
    return (request: Parameters<WorkerProcessSpawner>[0], productionSpawn = spawn) => {
      const port = productionSpawn(request);
      const child = port.nativeProcess;
      if (child === undefined) throw new Error("the production spawner returned no native process");
      stops.push(ownWorkerChild(child));
      records.push({ argv: request.args, pid: port.pid, child });
      return port;
    };
  }

  async function cleanup() {
    const errors = await drainCleanups(cleanups, barrier);
    releaseAdmissionFixtures();
    for (const root of roots.splice(0)) { try { releaseAdmissionFixture(root); rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); } }
    if (errors.length > 0) throw new AggregateError(errors, `afterEach cleanup failed (${String(errors.length)} error(s))`);
  }
  return { stubLaunch, PL, STUB_CLI_PATH, REPO_ROOT, required, roots, cleanups, realStubSpawner, pidAlive, waitFor, nextCommandId, envelope, cleanup };
}
