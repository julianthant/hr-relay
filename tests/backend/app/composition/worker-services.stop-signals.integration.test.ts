import assert from "node:assert/strict";
import { it } from "vitest";
import { testProcessImport } from "../../../support/compiled-process.js";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";
import { scaledMs } from "../../../support/time-scale.js";

const SERVICES_MODULE = new URL("../../../../src/backend/app/composition/worker-services.ts", import.meta.url).href;

it.skipIf(process.platform === "win32").each(["SIGINT", "SIGHUP"] as const)("asks the worker to stop on %s and survives a second one", async signal => {
  let output = "";
  const closure = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  const owned = await startOwnedChild({
    command: process.execPath, args: ["--conditions=development", "--import", testProcessImport(), "--input-type=module", "--eval", `
      import { listenForStop } from ${JSON.stringify(SERVICES_MODULE)};
      const stopController = new AbortController();
      const custody = { receivedProcessSignal: false };
      stopController.signal.addEventListener("abort", () => process.stdout.write("asked\\n"));
      listenForStop({ stopController, workerId: "synthetic", input: {}, custody,
        database: { authority: { runs: { listByWorker: () => [] } } } });
      const step = setInterval(() => undefined, 1000);
      process.stdin.once("data", () => {
        process.stdout.write(stopController.signal.reason.message + " " + custody.receivedProcessSignal + "\\n");
        custody.removeStopListeners();
        clearInterval(step);
        process.stdin.destroy();
      });
      process.stdout.write("listening\\n");
    `], readyMs: scaledMs(30_000), stopMs: 5_000, expectedExit: 0,
    async ready(child) {
      child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
      child.once("close", (code, closedBy) => closure.resolve({ code, signal: closedBy }));
      await new Promise(resolve => child.stdout.once("data", resolve));
    },
  });
  const pause = () => new Promise(resolve => setTimeout(resolve, scaledMs(100)));
  try {
    owned.child.kill(signal);
    await pause();
    owned.child.kill(signal);
    await pause();
    owned.child.stdin.write("report\n");
    const hung = Promise.withResolvers<never>();
    const limit = setTimeout(() => { hung.reject(new Error(`the worker stub did not end\n${output}`)); }, scaledMs(10_000));
    const ended = await Promise.race([closure.promise, hung.promise]).finally(() => { clearTimeout(limit); });
    assert.deepEqual(ended, { code: 0, signal: null }, output);
    assert.equal(output, `listening\nasked\nworker synthetic received ${signal} true\n`);
  } finally { await owned.stop(); }
});
