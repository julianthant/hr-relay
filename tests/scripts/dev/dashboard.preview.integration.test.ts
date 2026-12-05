import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { z } from "zod";
import { runDevDashboard } from "../../../scripts/dev/dashboard.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";

const profileState = "/api/v1/profile/state";

async function availablePorts(count: number): Promise<number[]> {
  const listeners: RuntimeLifetimeLock[] = [];
  try {
    for (let index = 0; index < count; index++) listeners.push(await RuntimeLifetimeLock.acquire(0));
    return listeners.map(listener => listener.port);
  } finally {
    await Promise.all(listeners.map(listener => listener.close()));
  }
}

function startPreview(storeDirectory: string, [backendPort, lockPort, frontendPort]: readonly number[]) {
  assert.ok(backendPort && lockPort && frontendPort);
  const signals = new EventEmitter(), errors: string[] = [];
  const done = runDevDashboard({ preview: { storeDirectory, backendPort, lockPort, frontendPort },
    signals, writeError: error => { errors.push(error); } });
  return { backend: `http://127.0.0.1:${backendPort}`, origin: `http://127.0.0.1:${frontendPort}`, lockPort,
    stop: () => { signals.emit("SIGTERM"); return done; },
    async ready() {
      return await Promise.race([
        done.then(code => { throw new Error(`preview exited ${code}: ${errors.join("")}`); }),
        vi.waitFor(async () => {
          const response = await fetch(`http://127.0.0.1:${frontendPort}${profileState}`);
          assert.equal(response.status, 200);
          return await response.json() as unknown;
        }, { timeout: 18_000 }),
      ]);
    },
  };
}

function post(origin: string, path: string, session?: string) {
  return fetch(origin + path, { method: "POST", headers: {
    origin, "content-type": "application/json", ...(session === undefined ? {} : { "x-relay-session": session }),
  }, body: "{}" });
}

it("serves two previews on their own ports and stores without opening seeded credentials or starting a run", async () => {
  const seeded = await createBoundProfileFixture();
  const empty = mkdtempSync(join(realpathSync(tmpdir()), "relay-empty-preview-"));
  const running: ReturnType<typeof startPreview>[] = [];
  try {
    await seeded.closeController();
    const protectedRecord = join(seeded.stateRoot, "credentials", "protected.json");
    writeFileSync(protectedRecord, "unreadable fixture credential");
    const pepper = join(seeded.workspace, ".tracker", "data", "machine", "profile-pepper");
    writeFileSync(pepper, "unreadable fixture verifier");
    const ports = await availablePorts(6);
    const withProfile = startPreview(seeded.workspace, ports.slice(0, 3));
    running.push(withProfile);
    const withoutProfile = startPreview(empty, ports.slice(3));
    running.push(withoutProfile);

    const [saved, fresh] = await Promise.all([withProfile.ready(), withoutProfile.ready()]);
    assert.deepEqual(saved, { state: "signed-out", signUpRequired: false, resumable: true });
    assert.deepEqual(fresh, { state: "signed-out", signUpRequired: true });
    const direct = await fetch(withoutProfile.backend + profileState);
    assert.deepEqual(await direct.json(), fresh);
    await assert.rejects(RuntimeLifetimeLock.acquire(withProfile.lockPort), { name: "RuntimeAlreadyRunningError" });
    await assert.rejects(RuntimeLifetimeLock.acquire(withoutProfile.lockPort), { name: "RuntimeAlreadyRunningError" });

    const resumed = await post(withProfile.origin, "/api/v1/profile/resume");
    assert.equal(resumed.status, 200);
    const session = resumed.headers.get("x-relay-session");
    assert.ok(session);
    assert.equal(z.object({ state: z.string() }).parse(await resumed.json()).state, "active");
    const start = await post(withProfile.origin, "/api/v1/start-plans", session);
    assert.equal(start.status, 409);
    assert.equal(z.object({ code: z.string() }).parse(await start.json()).code, "PREFLIGHT_BLOCKED");
    const browser = await post(withoutProfile.origin, "/api/v1/profile/onboarding/duo/browser");
    assert.equal(browser.status, 403);
    const credentialRead = await fetch(withProfile.origin + "/api/v1/profile/account/duo-keys", {
      headers: { "x-relay-session": session },
    });
    assert.equal(credentialRead.status, 403);
    const emptyMachine = join(empty, ".tracker", "data", "machine");
    assert.equal(existsSync(join(emptyMachine, "profile-pepper")), false);
    assert.equal(existsSync(join(emptyMachine, "profile-verifiers.json")), false);
    assert.equal(readFileSync(protectedRecord, "utf8"), "unreadable fixture credential");
    assert.equal(readFileSync(pepper, "utf8"), "unreadable fixture verifier");
    assert.deepEqual(await Promise.all(running.map(preview => preview.stop())), [0, 0]);
  } finally {
    await Promise.all(running.map(preview => preview.stop()));
    await seeded.close();
    rmSync(empty, { recursive: true, force: true });
  }
});
