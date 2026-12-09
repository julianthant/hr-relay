import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { it } from "vitest";
import { workerExecArgv } from "../../../../src/backend/app/host/backend-entry.js";
import { workerBootstrapEnvironment } from "../../../../src/models/config/secrets.js";

const probe = (first: string[]) => new Promise<unknown>((resolve, reject) => {
  const worker = new Worker(new URL("../../../support/fixtures/backend/dashboard-lane-load-probe.js", import.meta.url),
    { workerData: { first }, execArgv: workerExecArgv(), env: workerBootstrapEnvironment() });
  worker.once("message", resolve);
  worker.once("error", reject);
});

it("probes total and blocked milliseconds of each navigation warm-up load", async () => {
  const plain = await probe([]);
  const split = await probe(["../models/failures/error-catalog.js", "storage/sqlite/authority-database.js", "app/registries/task-registry.js", "app/registries/workflow-registry.js"]);
  assert.fail(`PROBE plain [${String(plain)}]\nPROBE split [${String(split)}]`);
}, 120_000);
