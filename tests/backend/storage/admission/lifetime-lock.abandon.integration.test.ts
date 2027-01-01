import assert from "node:assert/strict";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { it } from "vitest";
import { createAdmissionChildFixtures } from "../../../support/helpers/storage/admission-child-fixtures.js";
import { RuntimeAlreadyRunningError, RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";

it("keeps the worker's listener reserved after abnormal controller shutdown until worker exit", async () => {
  const lock = await RuntimeLifetimeLock.acquire(0);
  let abandoned = false;
  let retirements = 0;
  lock.onBeforeListenerClose(() => {
    lock.assertHeld();
    retirements++;
  });
  try {
    const root = realpathSync(".");
    lock.initializeWorkspace(root, () => {});
    const { child } = createAdmissionChildFixtures([]).launch(`
      process.once("message", (_, listener) => {
        process.on("message", () => process.exit(0));
        process.send(listener.listening);
      });
    `, root);
    const closed = once(child, "close");
    try {
      const ready = once(child, "message");
      await lock.share(child);
      assert.deepEqual(await ready, [true, undefined]);
      const survivors = await lock.abandonUnexitedChildren(new Error("drain failed"));
      abandoned = survivors.length > 0;
      assert.deepEqual(survivors, [child.pid]);
      assert.equal(retirements, 1);
      await lock.abandonUnexitedChildren(new Error("repeated abandonment"));
      assert.equal(retirements, 1);
      await assert.rejects(async () => {
        const contender = await RuntimeLifetimeLock.acquire(lock.port);
        await contender.close();
      }, RuntimeAlreadyRunningError);
    } finally {
      child.kill();
      await closed;
    }
  } finally {
    if (!abandoned) await lock.close();
  }
  const next = await RuntimeLifetimeLock.acquire(lock.port);
  await next.close();
});
