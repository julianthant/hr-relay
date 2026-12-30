// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterAll, afterEach, it, vi } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { createPreflightAdmission } from "../../../../src/rules/preflight/preflight-admission.js";
import { requiredPreflightChecks } from "../../../../src/models/preflight/preflight.js";
import { PREFLIGHT_CHECKS } from "../../../../src/models/runtime/runtime-dependencies.js";
import { createTimeoutDeadlineScheduler } from "../../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { StartPlanRequestSchema } from "../../../../src/models/dashboard/start-plan.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { act } from "react";
import { runDialogReadiness } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { PreflightCheckIdSchema } from "../../../../src/models/preflight/preflight-contract.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createMountedRerunWorld } from "../../../support/helpers/dashboard/mounted-rerun-world.js";

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());
const { setup, mount, cleanup, press, reachChecks, checkbox, button, fill, text } = createMountedRerunWorld(profiles.create);
afterEach(async () => { vi.restoreAllMocks(); await cleanup(); });

async function closeAndCheckFocus(rerun: boolean): Promise<void> {
  await press("Close");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  assert.equal(document.activeElement?.textContent, rerun ? "Rerun source" : "Run workflow");
}

function readinessWorld(blocked: () => boolean) {
  return setup(clock => createPreflightAdmission({ clock, scheduler: createTimeoutDeadlineScheduler(clock), validate() {},
      runners: scope => requiredPreflightChecks(scope.requestedCapabilities).map(check => {
        const spec = PREFLIGHT_CHECKS.find(entry => entry.id === check);
        assert.ok(spec);
        return { check, kind: spec.runner, async run() { return blocked()
          ? { check, state: "unhealthy" as const, summary: "PRIVATE_KERNEL_MARKER", impact: "Controlled failure" }
          : { check, state: "healthy" as const, summary: "Controlled healthy detector" }; } };
      }) }));
}

for (const rerun of [false, true]) {
  const warned = 0;
  const start = rerun ? "Start live run" : "Start dry run", firstStart = rerun ? `${start} again` : start;
  async function review(h: Awaited<ReturnType<typeof setup>>, client: DashboardClient = h.client, expireAfterPlan = true) {
    let planned = false;
    const expiring = { ...client, submitStartPlan: async (request: unknown) => {
      const plan = await client.submitStartPlan(request);
      if ((plan.rerun?.warnings.length ?? 0) > 0 && StartPlanRequestSchema.parse(request).warningAcknowledgment === undefined) return plan;
      if (!planned && expireAfterPlan) { h.clock.advanceWall(600_000); h.clock.advanceMonotonic(600_000); }
      planned = true;
      return plan;
    } };
    const replaceBinding = await mount(h, rerun ? await h.completeSource() : undefined, expiring);
    if (rerun) { await press("Next"); }
    else { const box = document.querySelector("textarea"); assert.ok(box); await fill(box, "10812345"); await press("Next"); }
    if (rerun) await reachChecks(start);
    else await act(async () => checkbox("Dry run").click());
    return replaceBinding;
  }
  it(`${rerun ? "Rerun" : "Run"} re-previews an expired plan and requires another Start`, async () => {
    const h = await setup(); await review(h);
    await press(start);
    assert.ok(text().includes("Review the rebuilt plan"));
    assert.equal(document.querySelector('[role="dialog"]') !== null, true);
    assert.equal(text().includes("Run not started"), false);
    assert.equal(h.submissions.length, 2 + warned);
    assert.deepEqual(h.submissions[1 + warned], h.submissions[warned]);
    assert.equal(h.finalCommands.length, 1);
    assert.equal(window.sessionStorage.length, 0);
    await press(start);
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(h.finalCommands.length, 2);
    assert.equal(h.queueRoots.length, rerun ? 2 : 1);
    const original = StartCommandRequestSchema.parse(h.finalCommands[0]), refreshed = StartCommandRequestSchema.parse(h.finalCommands[1]);
    assert.notEqual(original.target.startPlanId, refreshed.target.startPlanId);
    assert.notEqual(original.commandId, refreshed.commandId);
  });
  it(`${rerun ? "Rerun" : "Run"} keeps the dialog open with the reason of a real readiness refusal and starts nothing`, async () => {
    let blocked = false;
    let asked = 0;
    let reads = 0;
    const h = await readinessWorld(() => blocked);
    await review(h, {
      ...h.client,
      readPreflight: async selection => {
        if (!blocked) return h.client.readPreflight(selection);
        reads += 1;
        return runDialogReadiness([{ check: PreflightCheckIdSchema.parse("fiscal.current"), status: "fail", summary: "Set fiscal dates" }]);
      },
      submitStartPlan: async request => {
        const plan = await h.client.submitStartPlan(request);
        if (++asked > warned) blocked = true;
        return plan;
      },
    }, false);
    await press(start);
    assert.equal(document.querySelector('[role="dialog"]') === null, false);
    assert.equal(reads, 1);
    assert.equal(document.querySelectorAll('[data-run-check-fix="fiscal.current"]').length, 1);
    assert.equal(text().split("Set fiscal dates").length - 1, 1);
    assert.equal(text().split(ERROR_CATALOG.RUN_START_READINESS_BLOCKED.text).length - 1, 0);
    assert.equal(document.querySelectorAll("footer [role=alert]").length, 0);
    assert.equal(button(start).disabled, true);
    await act(async () => button(start).click());
    assert.equal(asked, 1);
    assert.equal(document.querySelector('[data-slot="toast"]') === null, true);
    for (const privateText of ["PRIVATE_KERNEL_MARKER", "RUN_START_READINESS_BLOCKED", "The start was refused", "Command result", "nothing is enqueued"]) assert.equal(text().includes(privateText), false);
    assert.equal(window.sessionStorage.length, 0);
    assert.equal(h.queueRoots.length, rerun ? 1 : 0);
    assert.equal(h.finalCommands.length, 1);
    await closeAndCheckFocus(rerun);
  });
  it(`${rerun ? "Rerun" : "Run"} offers another Start after a refused plan and a clear recheck`, async () => {
    let blocked = false;
    let reads = 0;
    const h = await readinessWorld(() => blocked);
    await review(h, {
      ...h.client,
      submitStartPlan: request => {
        blocked = true;
        return h.client.submitStartPlan(request);
      },
      readPreflight: selection => {
        if (blocked) reads += 1;
        return h.client.readPreflight(selection);
      },
    }, false);
    await press(start);
    assert.equal(reads, 1);
    assert.equal(document.querySelector("footer [role=alert]")?.textContent, "Checks changed, try again");
    assert.equal(button(start).disabled, false);
    assert.equal(h.submissions.length, 1);
    assert.equal(h.finalCommands.length, 0);
    assert.equal(h.queueRoots.length, rerun ? 1 : 0);
  });
  it(`${rerun ? "Rerun" : "Run"} keeps the dialog open with a safe reason if expiry re-preview fails`, async () => {
    const h = await setup(); let previews = 0;
    await review(h, { ...h.client, submitStartPlan: async request => {
      if (++previews > 1 + warned) throw new Error("PRIVATE_REPREVIEW_MARKER");
      return h.client.submitStartPlan(request);
    } });
    await press(start);
    assert.equal(document.querySelector('[role="dialog"]') === null, false);
    assert.equal(document.querySelector('[data-slot="toast"]') === null, true);
    assert.ok(text().includes(ERROR_CATALOG.RUN_START_READINESS_UNAVAILABLE.text));
    assert.equal(text().includes("PRIVATE_REPREVIEW_MARKER"), false);
    assert.equal(h.finalCommands.length, 1); assert.equal(previews, 2 + warned);
    assert.equal(window.sessionStorage.length, 0);
    await closeAndCheckFocus(rerun);
  });
  it(`${rerun ? "Rerun" : "Run"} coalesces Start while expiry re-preview is pending`, async () => {
    const h = await setup(); const gate = Promise.withResolvers<void>(); let previews = 0;
    await review(h, { ...h.client, submitStartPlan: async request => {
      if (++previews > 1 + warned) await gate.promise;
      return h.client.submitStartPlan(request);
    } });
    await act(async () => { button(firstStart).click(); button(firstStart).click(); });
    assert.equal(previews, 2 + warned); assert.equal(h.finalCommands.length, 1);
    assert.equal(button(rerun ? "1 Steps" : "1 Input").disabled, true, "the draft cannot move under the re-preview");
    await act(async () => gate.resolve());
    assert.equal(text().includes("Run not started"), false);
    assert.equal(h.finalCommands.length, 1);
    await press(start); assert.equal(h.finalCommands.length, 2);
  });
  for (const replacement of ["scope", "close"] as const) it(`${rerun ? "Rerun" : "Run"} ignores an expiry response after ${replacement} replacement`, async () => {
    const h = await setup(); const gate = Promise.withResolvers<void>(); let previews = 0;
    const client = { ...h.client, submitStartPlan: async (request: unknown) => {
      if (++previews > 1 + warned) await gate.promise;
      return h.client.submitStartPlan(request);
    } };
    const replaceBinding = await review(h, client);
    await act(async () => button(firstStart).click());
    if (replacement === "scope") await replaceBinding(client, { requestKey: 1 });
    else await press("Close");
    await act(async () => gate.resolve());
    assert.equal(text().includes("Review the rebuilt plan"), false);
    assert.equal(text().includes("Run not started"), false);
    assert.equal(h.finalCommands.length, 1);
  });

  it(`${rerun ? "Rerun" : "Run"} finds a lost expiry refusal and re-previews the plan as after an answered one`, async () => {
    const h = await setup();
    await review(h);
    h.loseResponse();
    await press(start);
    await vi.waitFor(() => assert.ok(text().includes("Review the rebuilt plan")), { timeout: 10_000 });
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.submissions.length, 2 + warned);
    assert.equal(window.sessionStorage.length, 0);
    await press(start);
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(h.finalCommands.length, 2);
    assert.equal(h.queueRoots.length, rerun ? 2 : 1);
  });
}
