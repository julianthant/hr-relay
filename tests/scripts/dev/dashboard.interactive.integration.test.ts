import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { runDevDashboard } from "../../../scripts/dev/dashboard.js";
import { workerBootstrapEnvironment } from "../../../src/models/config/secrets.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";

const root = fileURLToPath(new URL("../../..", import.meta.url));

async function freePorts(): Promise<readonly number[]> {
  const locks = await Promise.all([0, 0, 0].map(port => RuntimeLifetimeLock.acquire(port)));
  const ports = locks.map(lock => lock.port);
  await Promise.all(locks.map(lock => lock.close()));
  return ports;
}

function seedStore(store: string): void {
  mkdirSync(store, { mode: 0o700 });
  const seeded = spawnSync(process.execPath, ["--conditions=development", "--import", "tsx", "scripts/seeds/scenarios.ts", "everyday", store],
    { cwd: root, encoding: "utf8", env: { ...workerBootstrapEnvironment(), RELAY_RUNTIME_PROFILE: "development" } });
  assert.equal(seeded.status, 0, seeded.stderr);
}

it("serves an interactive rehearsal that names itself, refuses outside work and closes cleanly", async () => {
  const temporary = mkdtempSync(join(realpathSync(tmpdir()), "relay-interactive-")), storeDirectory = join(temporary, "store");
  try {
    seedStore(storeDirectory);
    const [backendPort, lockPort, frontendPort] = await freePorts();
    assert.ok(backendPort && lockPort && frontendPort);
    const signals = new EventEmitter(), errors: string[] = [], origin = `http://127.0.0.1:${String(frontendPort)}`;
    const done = runDevDashboard({ seeded: { storeDirectory, backendPort, lockPort, frontendPort }, interactive: true, signals,
      writeError: error => { errors.push(error); } });
    try {
      const environment = await Promise.race([
        done.then(code => { throw new Error(`interactive exited ${String(code)}: ${errors.join("")}`); }),
        vi.waitFor(async () => {
          const response = await fetch(`${origin}/api/v1/environment`);
          assert.equal(response.status, 200);
          return await response.json() as unknown;
        }, { timeout: 18_000 }),
      ]);
      expect(environment).toEqual({ kind: "installed", profile: "development", scenario: "everyday", interactive: true });
      const state = await (await fetch(`${origin}/api/v1/profile/state`)).json() as unknown;
      expect(state).toMatchObject({ state: "active" });
      for (const path of ["/api/v1/settings/path-picker", "/api/v1/settings/chatgpt-account/sign-in", "/api/v1/profile/delete-account"]) {
        const reply = await fetch(origin + path, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
        assert.equal(reply.status, 403);
        expect(await reply.json()).toMatchObject({ code: "SAMPLE_RUN_REFUSED" });
      }
    } finally { signals.emit("SIGTERM"); }
    assert.equal(await done, 0, errors.join(""));
    assert.equal(existsSync(`${storeDirectory}.seeded-running`), false);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 60_000);
