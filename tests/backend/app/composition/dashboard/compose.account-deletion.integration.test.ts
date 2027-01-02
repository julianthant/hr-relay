import assert from "node:assert/strict";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { it, vi } from "vitest";
import { composeDashboardApplication } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { reconcileStartupCrash } from "../../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { acquireEntrypointAdmission } from "../../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import * as closure from "../../../../../src/backend/storage/maintenance/process-closure.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../../src/dashboard/state/client-context.js";
import { ABSENCE_1, ABSENCE_2 } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { createRunRecordServiceTestWorld } from "../../../../support/helpers/backend/run-record-service-world.js";
import { attemptingOwnedWrite } from "../../../../support/helpers/backend/worker-lifetime-world.js";
import { withScopedDom } from "./compose.assistant-dom.js";

async function endedWithoutSaving(world: ReturnType<typeof createRunRecordServiceTestWorld>) {
  const f = await world.interruptedFixture({ nativePaths: true });
  const { database, clock } = f;
  const { writeIntents } = database.authority;
  const intent = await attemptingOwnedWrite({ database, fence: async input => writeIntents.fenceAttempt(input) }, f.run);
  const { writeIntentId, generation, version, idempotencyKeyDigest, fencedAt } = intent;
  const now = clock.now().toISOString();
  const evidence = [ABSENCE_1, ABSENCE_2].map(row => ({ ...row, idempotencyKeyDigest, observedAt: fencedAt }));
  writeIntents.settleRetryable({ writeIntentId, generation, expectedVersion: version, now,
    settlement: { state: "safe-to-retry", writeIntentId, generation, decidedAt: now, evidence } });
  reconcileStartupCrash({ ...f, lifecycle: f.service });
  assert.equal(database.authority.runs.get(f.run.envelope.runId)?.lifecycle.state, "terminal");
  assert.deepEqual(database.custody.readProfileResourceCustody().provedAbsentWriteAttempts, [intent.currentAttemptId]);
  const workspace = f.machine.readInstallationContext()?.workspace;
  assert.ok(workspace);
  await f.closeController();
  return { workspace, clock, root: f.root };
}

async function eraseFromSettings(origin: string, root: string) {
  const replies: number[] = [];
  const client = createDashboardClient({ baseUrl: origin, fetchImpl: async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    const reply = await fetch(url, { ...init, headers });
    if (new URL(url).pathname === "/api/v1/profile/delete-account") replies.push(reply.status);
    return reply;
  } });
  await withScopedDom({ html: '<div id="root"></div>', url: `${origin}/?settings=account`, resizeObserver: true, locks: true },
    async () => {
      const { DashboardApp } = await import("../../../../../src/dashboard/app/dashboard-app.js");
      return createElement(DashboardClientProvider, { client, children: createElement(DashboardApp) });
    }, async ({ dom }) => {
      const { document } = dom.window;
      const trigger = await vi.waitFor(() => {
        const button = document.querySelector<HTMLButtonElement>('button[aria-label="Erase"]:enabled');
        assert.ok(button, document.body.textContent ?? "");
        return button;
      }, { timeout: 20_000 });
      await act(async () => trigger.click());
      const dialog = document.querySelector('[role="dialog"]');
      assert.ok(dialog);
      assert.match(dialog.textContent ?? "", /Erase Relay data/u);
      assert.deepEqual(replies, []);
      assert.ok(existsSync(join(root, "state.db")));
      const confirm = [...dialog.querySelectorAll("button")].find(button => button.textContent === "Erase");
      assert.ok(confirm);
      await act(async () => confirm.click());
      await vi.waitFor(() => {
        assert.deepEqual(replies, [200]);
        assert.equal(existsSync(root), false);
        assert.equal(document.querySelector('[aria-label="Account"]'), null);
        assert.ok(document.querySelector(".dashboard-shell"));
      }, { timeout: 20_000 });
    });
}

async function eraseFromWorkspace({ workspace, root, clock }: Awaited<ReturnType<typeof endedWithoutSaving>>) {
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try {
    const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    try {
      const app = await composeDashboardApplication({ lifetimeLock: lifetime, admission, repoRoot: workspace, clock,
        isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners });
      try { await eraseFromSettings(`http://127.0.0.1:${app.port}`, root); }
      finally { await app.stop(); }
    } finally { admission.release(); }
  } finally { await lifetime.close(); }
}

it("erases local data from Settings after the ended run's current attempt was proved absent", async () => {
  const world = createRunRecordServiceTestWorld();
  using _host = vi.spyOn(closure.profileProcessQuery, "supported").mockReturnValue(true);
  using _census = vi.spyOn(closure, "proveProfileRootsUnused").mockImplementation(roots => assert.ok(roots.length > 0));
  try {
    const fixture = await endedWithoutSaving(world);
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(fixture.workspace, name));
    await eraseFromWorkspace(fixture);
  } finally { await world.cleanup(); }
});
