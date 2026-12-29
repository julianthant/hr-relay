import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApplicationLifecycle } from "../../../../src/backend/runs/lifecycle/application-lifecycle.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { lifecycleModel } from "./lifecycle-model.js";

export function installFailedUpdateHold(barrier: string, database: () => AuthorityDatabase | undefined) {
  let started = false;
  const timer = setInterval(() => {
    if (started || !existsSync(join(barrier, "hold-update"))) return;
    started = true;
    clearInterval(timer);
    void hold(database(), barrier).catch((cause: unknown) => {
      throw new Error("shutdown-update-hold-fixture-failed", { cause });
    });
  }, 5);
  return { [Symbol.dispose]() { clearInterval(timer); } };
}

async function hold(database: AuthorityDatabase | undefined, barrier: string) {
  assert.ok(database, "shutdown-update-hold-database-required");
  assert.equal(database.authority.runs.admission().state, "open");
  let installs = 0;
  const failure = new Error("synthetic installer failure");
  const lifecycle = createApplicationLifecycle({ database, model: lifecycleModel(database),
    requestQuit() { throw new Error("shutdown-update-hold-unexpected-quit"); }, onFailure(error) { throw error; },
    updateHost: { pending: () => true, async install() {
      installs++;
      throw failure;
    } } });
  try {
    assert.equal((await lifecycle.snapshot()).update, "pending");
    await assert.rejects(lifecycle.installIdleUpdate(), (error: unknown) => error instanceof Error
      && error.message === "application-update-install-failed" && error.cause === failure);
    assert.equal(installs, 1);
    const admission = database.authority.runs.admission();
    assert.ok(admission.state === "draining" && admission.hold === "update");
    writeFileSync(join(barrier, "update-held"), JSON.stringify({ installs, failed: true, admission }));
  } finally { lifecycle.dispose(); }
}
