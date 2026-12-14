import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { it } from "vitest";
import { RuntimeAlreadyRunningError, RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";

it("keeps the worker's listener reserved after abnormal controller shutdown until worker exit", async () => {
  const lock = await RuntimeLifetimeLock.acquire(0);
  lock.initializeWorkspace(realpathSync("."), () => {});
  const child = spawn(process.execPath, ["--eval", `
    process.once("message", (_, listener) => {
      process.on("message", () => process.exit(0));
      process.send(listener.listening);
    });
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const closed = once(child, "close");
  try {
    const ready = once(child, "message");
    await lock.share(child);
    assert.deepEqual(await ready, [true, undefined]);
    assert.deepEqual(await lock.abandonUnexitedChildren(new Error("drain failed")), [child.pid]);
    await assert.rejects(RuntimeLifetimeLock.acquire(lock.port), RuntimeAlreadyRunningError);
  } finally {
    child.kill();
    await closed;
  }
  const next = await RuntimeLifetimeLock.acquire(lock.port);
  await next.close();
});
