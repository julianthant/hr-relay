import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "vitest";
import { testProcessImport } from "../../../../support/compiled-process.js";
import { scaledMs } from "../../../../support/time-scale.js";

const SERVICES_MODULE = new URL("../../../../../src/backend/app/composition/worker-services.ts", import.meta.url).href;

it.skipIf(process.platform === "win32").each(["SIGINT", "SIGHUP"])("asks the worker to stop on %s and survives a second one", signal => {
  const child = spawnSync(process.execPath, ["--conditions=development", "--import", testProcessImport(), "--input-type=module", "--eval", `
    import { listenForStop } from ${JSON.stringify(SERVICES_MODULE)};
    const stopController = new AbortController();
    const custody = { receivedProcessSignal: false };
    listenForStop({ stopController, workerId: "synthetic", input: {}, custody,
      database: { authority: { runs: { listByWorker: () => [] } } } });
    for (const attempt of [1, 2]) {
      process.kill(process.pid, ${JSON.stringify(signal)});
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    process.stdout.write(JSON.stringify({ reason: stopController.signal.reason.message, received: custody.receivedProcessSignal }));
    custody.removeStopListeners();
  `], { encoding: "utf8", timeout: scaledMs(30_000) });
  assert.equal(child.error, undefined);
  assert.equal(child.signal, null);
  assert.equal(child.status, 0);
  assert.deepEqual(JSON.parse(child.stdout), { reason: `worker synthetic received ${signal}`, received: true });
});
