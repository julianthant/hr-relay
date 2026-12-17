import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { z } from "zod";
import { runDevDashboard } from "../../../scripts/dev/dashboard.js";
import { SEEDED_FOLDER_MARKERS, seededViteCacheDirectory, reserveSeededFolders } from "../../../src/backend/app/config/launch-workspace.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { DASHBOARD_FRONTEND_OWNER_PATH } from "../../../src/backend/transports/http/frontend-owner.js";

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

class SeededExitedEarlyError extends Error {}

async function anyPortHeld(ports: readonly number[]): Promise<boolean> {
  for (const port of ports) {
    try { await (await RuntimeLifetimeLock.acquire(port)).close(); }
    catch (error) {
      if (error instanceof Error && error.name === "RuntimeAlreadyRunningError") return true;
      throw error;
    }
  }
  return false;
}

async function startSeededPair(stores: readonly string[], running: ReturnType<typeof startSeeded>[]): Promise<{ ports: number[]; states: unknown[] }> {
  for (let attempt = 1; ; attempt++) {
    const ports = await availablePorts(9);
    running.splice(0, running.length, ...stores.map((store, index) => startSeeded(store, ports.slice(index * 3, index * 3 + 3))));
    try { return { ports, states: await Promise.all(running.map(seeded => seeded.ready())) }; }
    catch (error) {
      if (!(error instanceof SeededExitedEarlyError) || attempt === 3) throw error;
      await Promise.all(running.map(seeded => seeded.stop()));
      if (!await anyPortHeld(ports)) throw error;
    }
  }
}

function startSeeded(storeDirectory: string, [backendPort, lockPort, frontendPort]: readonly number[], webArgs?: readonly string[]) {
  assert.ok(backendPort && lockPort && frontendPort);
  const signals = new EventEmitter(), errors: string[] = [];
  const done = runDevDashboard({ seeded: { storeDirectory, backendPort, lockPort, frontendPort },
    ...(webArgs === undefined ? {} : { webArgs }), signals, writeError: error => { errors.push(error); } });
  return { backend: `http://127.0.0.1:${backendPort}`, origin: `http://127.0.0.1:${frontendPort}`, lockPort,
    stop: () => {
      signals.emit("SIGTERM");
      return done;
    },
    async ready() {
      return await Promise.race([
        done.then(code => { throw new SeededExitedEarlyError(`seeded exited ${code}: ${errors.join("")}`); }),
        vi.waitFor(async () => {
          const response = await fetch(`http://127.0.0.1:${frontendPort}${profileState}`);
          assert.equal(response.status, 200);
          return await response.json() as unknown;
        }, { timeout: 18_000 }),
      ]);
    },
  };
}

function post(origin: string, path: string) {
  return fetch(origin + path, { method: "POST", headers: {
    origin, "content-type": "application/json",
  }, body: "{}" });
}

async function findOptimizedModule(origin: string): Promise<URL> {
  const modules = new Set(["/app/main.tsx"]);
  for (const path of modules) {
    const response = await fetch(new URL(path, origin));
    assert.equal(response.status, 200, path);
    const source = await response.text();
    for (const [, specifier] of source.matchAll(/\b(?:from\s*|import\s*\(?\s*)["'](\/(?!\/)[^"'\s]+)["']/gu)) {
      const url = new URL(specifier, origin);
      if (url.pathname.includes("/deps/")) return url;
      modules.add(specifier);
    }
  }
  assert.fail("the dashboard entry graph reaches no optimized dependency");
}

async function loadOptimizedModule(origin: string): Promise<string> {
  const url = await findOptimizedModule(origin);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /javascript/u);
  await response.arrayBuffer();
  return url.pathname;
}

it("serves two seeded dashboards on their own ports and stores without credentials, browsers or runs", async () => {
  const stores = [0, 1].map(() => mkdtempSync(join(realpathSync(tmpdir()), "relay-seeded-")));
  const running: ReturnType<typeof startSeeded>[] = [];
  try {
    const { ports, states } = await startSeededPair(stores, running);
    const [first, second] = running;
    const [reserved] = stores;
    assert.ok(first && second && reserved);

    const signedOut = { state: "signed-out", signUpRequired: true };
    assert.deepEqual(states, [signedOut, signedOut]);
    assert.deepEqual(await (await fetch(second.backend + profileState)).json(), signedOut);
    const [firstDependency, secondDependency] = await Promise.all(running.map(seeded => loadOptimizedModule(seeded.origin)));
    assert.notEqual(firstDependency, secondDependency, "each Vite server serves its own optimizer output");
    for (const seeded of running) {
      await assert.rejects(RuntimeLifetimeLock.acquire(seeded.lockPort), { name: "RuntimeAlreadyRunningError" });
    }
    assert.throws(() => startSeeded(reserved, ports.slice(6)), { name: "SeededLaunchRefusedError", field: "storeDirectory" });

    const start = await post(first.origin, "/api/v1/start-plans");
    assert.equal(start.status, 404);
    assert.equal(z.object({ code: z.string() }).parse(await start.json()).code, "ROUTE_NOT_FOUND");
    assert.equal((await post(first.origin, "/api/v1/profile/resume")).status, 404);
    assert.equal((await post(second.origin, "/api/v1/profile/onboarding/duo/browser")).status, 404);
    assert.equal((await fetch(first.origin + "/api/v1/profile/account/duo-keys")).status, 404);

    assert.deepEqual(await Promise.all(running.map(seeded => seeded.stop())), [0, 0]);
    for (const store of stores) {
      assert.equal(existsSync(`${store}.seeded-running`), false);
      assert.deepEqual(readdirSync(store), [".relay-seeded-store"]);
      assert.equal(existsSync(join(store, ".tracker")), false, "a seeded dashboard creates no credential or profile state");
    }
  } finally {
    await Promise.all(running.map(seeded => seeded.stop()));
    for (const store of stores) for (const path of [store, `${store}.seeded-running`]) rmSync(path, { recursive: true, force: true });
  }
}, 60_000);

it("names a stopped seeded dashboard's cache while another dashboard is serving", async () => {
  const temporary = realpathSync(tmpdir());
  const liveStore = mkdtempSync(join(temporary, "relay-seeded-"));
  const stoppedStore = mkdtempSync(join(temporary, "relay-seeded-"));
  const reservation = `${stoppedStore}.seeded-running`;
  const cache = seededViteCacheDirectory(stoppedStore);
  const ports = await availablePorts(6);
  const live = startSeeded(liveStore, ports.slice(0, 3));
  try {
    await live.ready();
    const dependency = await loadOptimizedModule(live.origin);
    const owner = await fetch(live.origin + DASHBOARD_FRONTEND_OWNER_PATH);
    assert.equal(owner.status, 200);
    const liveCache = seededViteCacheDirectory(await owner.text());
    const [backendPort, lockPort, frontendPort] = ports.slice(3);
    assert.ok(backendPort && lockPort && frontendPort);
    const release = reserveSeededFolders({ storeDirectory: stoppedStore, backendPort, lockPort, frontendPort }, stoppedStore);
    const restart = () => startSeeded(stoppedStore, ports.slice(3));
    try {
      assert.throws(restart, error => error instanceof Error && error.message.includes(cache) && error.message.includes(reservation));
      rmSync(reservation, { recursive: true });
      assert.throws(restart, error => error instanceof Error && error.message.includes(cache));
      assert.equal(existsSync(cache), true);
      assert.equal(existsSync(reservation), false);
      assert.equal(existsSync(join(liveCache, SEEDED_FOLDER_MARKERS.cache)), true);
      const response = await fetch(live.origin + dependency);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    } finally {
      release();
    }
  } finally {
    await live.stop();
    for (const path of [liveStore, stoppedStore, reservation, cache]) rmSync(path, { recursive: true, force: true });
  }
}, 60_000);

const SLOW_FRONTEND = ["-e", `
  const { frontendPort } = JSON.parse(process.env.RELAY_SEEDED_LAUNCH);
  require("node:http").createServer((request, response) => response.end("{}")).listen(frontendPort, "127.0.0.1");
  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 5000));
`];

it("keeps a seeded dashboard's store reserved until its frontend has closed", async () => {
  const store = mkdtempSync(join(realpathSync(tmpdir()), "relay-seeded-"));
  const ports = await availablePorts(6);
  const first = startSeeded(store, ports.slice(0, 3), SLOW_FRONTEND);
  let stopped: Promise<number> | undefined;
  try {
    await first.ready();
    const held = `${store}.seeded-running`;
    assert.throws(() => startSeeded(held, ports.slice(3)), { name: "SeededLaunchRefusedError", field: "storeDirectory" });
    assert.deepEqual([readdirSync(held), existsSync(`${held}.seeded-running`)], [[".relay-seeded-reservation"], false]);
    stopped = first.stop();
    await vi.waitFor(() => assert.rejects(fetch(first.backend + profileState)), { timeout: 3_000 });
    assert.throws(() => startSeeded(store, ports.slice(3)), { name: "SeededLaunchRefusedError", field: "storeDirectory" });
    assert.equal(await stopped, 0);
    const second = startSeeded(store, ports.slice(3));
    try { assert.deepEqual(await second.ready(), { state: "signed-out", signUpRequired: true }); }
    finally { assert.equal(await second.stop(), 0); }
  } finally {
    await (stopped ?? first.stop());
    for (const path of [store, `${store}.seeded-running`]) rmSync(path, { recursive: true, force: true });
  }
});
