import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import type { SeededLaunch } from "../../../src/models/config/define-runtime-isolation.js";
import { workerBootstrapEnvironment } from "../../../src/models/config/secrets.js";
import { storedRows } from "../../support/helpers/backend/dashboard-journey-process.js";
import type { JourneyCleanups } from "../../support/helpers/dashboard/run-journey-world.js";
import { startOwnedChild } from "../../support/helpers/owned-child.js";
import { scaledMs } from "../../support/time-scale.js";
import { runEntry } from "../seeds/node-child.js";

const PROFILE_DATABASE = /(?:^|[\\/])profiles[\\/][^\\/]+[\\/]state\.db$/u;

async function freePorts(): Promise<readonly number[]> {
  const locks = await Promise.all([0, 0, 0].map(port => RuntimeLifetimeLock.acquire(port)));
  const ports = locks.map(lock => lock.port);
  await Promise.all(locks.map(lock => lock.close()));
  return ports;
}

export const rehearsalFolder = (): string => mkdtempSync(join(realpathSync(tmpdir()), "relay-interactive-"));

export async function seedRehearsal(temporary: string) {
  const storeDirectory = join(temporary, "store");
  mkdirSync(storeDirectory, { mode: 0o700 });
  await runEntry(["scripts/seeds/scenarios.ts", "everyday", storeDirectory], "development");
  const [backendPort, lockPort, frontendPort] = await freePorts();
  assert.ok(backendPort && lockPort && frontendPort);
  const launch: SeededLaunch = { storeDirectory, backendPort, lockPort, frontendPort };
  return { launch, origin: `http://127.0.0.1:${String(frontendPort)}` };
}

export async function rehearsalEnvironment(origin: string): Promise<unknown> {
  const response = await fetch(`${origin}/api/v1/environment`);
  assert.equal(response.status, 200);
  return response.json();
}

function rehearsalDatabase(storeDirectory: string): string {
  const [path, ...others] = readdirSync(storeDirectory, { recursive: true, encoding: "utf8" }).filter(entry => PROFILE_DATABASE.test(entry));
  assert.ok(path !== undefined && others.length === 0, "the rehearsal store holds one person's database");
  return join(storeDirectory, path);
}

export async function startRehearsal(cleanups: JourneyCleanups, expectedExit: 0 | 1 = 0) {
  const temporary = rehearsalFolder();
  cleanups.push(() => { rmSync(temporary, { recursive: true, force: true }); });
  const { launch, origin } = await seedRehearsal(temporary);
  const output: string[] = [];
  const { child, stop } = await startOwnedChild({
    command: process.execPath,
    args: ["--conditions=development", "--import", "tsx", "scripts/dev/seeded-serve.ts", join(temporary, "dashboard"), JSON.stringify(launch), "development", "interactive"],
    env: workerBootstrapEnvironment(), stdio: "ipc", readyMs: scaledMs(60_000), stopMs: 20_000, skipTerm: true, expectedExit, reportForcedStop: true,
    async ready(child) {
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => { output.push(chunk.toString("utf8")); });
      await vi.waitFor(() => rehearsalEnvironment(origin), { timeout: scaledMs(60_000) });
    },
  }).catch((cause: unknown) => { throw new Error(`the interactive rehearsal did not start\n${output.join("")}`, { cause }); });
  cleanups.push(stop);
  const stored = storedRows(rehearsalDatabase(launch.storeDirectory));
  const seeded = new Set(stored.runs().map(run => run.runId));
  const writes = stored.writeCountAndAttempts();
  return { launcher: child, origin, output: () => output.join(""), stored,
    started: () => stored.runs().filter(run => !seeded.has(run.runId)),
    assertNoNewWrites() { assert.deepEqual(stored.writeCountAndAttempts(), writes); } };
}
