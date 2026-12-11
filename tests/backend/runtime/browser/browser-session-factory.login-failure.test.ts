import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { it } from "vitest";
import { PlaywrightWorkerSessionFactory, type BrowserSessionFactoryOptions } from "../../../../src/backend/runtime/browser/browser-session-factory.js";
import { FingerprintSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createBrowserSessionFactoryFixtures } from "../../../support/helpers/browser/session-factory-fixtures.js";
import { fixtureDuoCeremonyGate } from "../../../support/helpers/duo-ceremony-fixtures.js";

it("keeps the original login error when the session stops being current during sign-in", async () => {
  const clock = manualClock(new Date("2026-11-01T00:00:00Z")), workerId = WorkerIdSchema.parse("person-lookup-worker-1");
  const gate = await fixtureDuoCeremonyGate("ucpath", workerId, clock);
  const { withTempRuntime, factoryFor, fakeLauncher, recordingBindings } = createBrowserSessionFactoryFixtures(clock, randomUUID(), { schedule: () => ({ cancel() {} }) });
  let stale = false;
  const phases: string[] = [];
  class StaleDuringLogin extends PlaywrightWorkerSessionFactory {
    constructor(options: BrowserSessionFactoryOptions) {
      super({ ...options,
        assertCurrent: current => { if (stale) throw new Error("worker session superseded"); options.assertCurrent(current); },
        onDebug: (_worker, event) => { phases.push(event.phase); } });
    }
  }
  await withTempRuntime(async ({ config, root }) => {
    const baseBindings = recordingBindings();
    assert.ok(baseBindings.ucpath);
    const bindings = { ...baseBindings, ucpath: { ...baseBindings.ucpath, login: () => {
      stale = true;
      return Promise.reject(new Error("fixture sign-in failure"));
    } } };
    const resource = await factoryFor({ ...config, paths: { ...config.paths, browserProfileRoot: join(root, "profiles") } }, fakeLauncher(), bindings, undefined, undefined, StaleDuringLogin)
      .open({ workerId, workflowId: WorkflowIdSchema.parse("person-lookup"), system: "ucpath", instance: "prod",
        configFingerprint: FingerprintSchema.parse("a".repeat(64)), acceptDownloads: false, exclusive: false, signal: new AbortController().signal, duoCeremony: gate });
    try {
      await assert.rejects(resource.authentication.authenticate("ucpath", {}), /fixture sign-in failure/u);
      assert.ok(phases.includes("started") && phases.indexOf("failed") > phases.indexOf("started"), phases.join(","));
    } finally { stale = false; await resource.close({ reason: "worker-stop" }); gate.dispose(); }
  });
});
