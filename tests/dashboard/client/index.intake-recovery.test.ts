// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { IntakeCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { FIXTURE_INTAKE_VALIDATED } from "../../support/fixtures/dashboard/fixture-intake.js";
import { flush, mountIntakeWorkspace as mount, unmountIntakeWorkspace } from "../../support/helpers/dashboard/intake-workspace.js";

afterEach(unmountIntakeWorkspace);

it("restores a retained lost reply in the remounted intake workspace and checks only its receipt", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  assert.ok(before.validation.state === "validated");
  const validatedAt = "2026-08-03T17:10:00.000Z";
  const latest = {
    ...before,
    expectedVersion: before.expectedVersion + 1,
    updatedAt: validatedAt,
    validation: { ...before.validation, validatedAt, readAt: validatedAt },
  };
  let sent: ReturnType<typeof IntakeCommandRequestSchema.parse> | undefined;
  const h = await mount(before, {
    post: async request => {
      sent = IntakeCommandRequestSchema.parse(request);
      throw new Error("Synthetic private delivery detail");
    },
    read: async (count, url) => {
      if (!url.includes("/commands/")) return Response.json(count === 1 ? before : latest);
      assert.ok(sent);
      assert.ok(url.endsWith(`/commands/${sent.commandId}`));
      const result = {
        state: "applied",
        commandId: sent.commandId,
        affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }],
      };
      return Response.json({ state: "recorded", request: sent, result });
    },
  });
  await flush(() => h.button("Re-validate").click());
  assert.equal(h.calls.length, 1);
  assert.match(h.host.textContent ?? "", /No answer arrived for this step/u);
  const oldValidate = h.button("Re-validate");
  await h.render(false);
  assert.equal(oldValidate.isConnected, false);
  await h.render();

  const announcement = h.host.querySelector('[data-intake-problem] [role="status"]');
  assert.match(announcement?.textContent ?? "", /It may or may not have been saved/u);
  assert.doesNotMatch(h.host.textContent ?? "", /Synthetic private delivery detail/u);
  assert.equal(h.button("Re-validate").disabled, true);
  await flush(() => h.button("Re-validate").click());
  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.filter(url => url.includes("/commands/")).length, 0);
  const check = h.button("Check what happened");
  assert.equal(check.disabled, false);
  await flush(() => check.click());

  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.filter(url => url.includes("/commands/")).length, 1);
  assert.equal(h.host.textContent?.includes("Check what happened"), false);
  assert.equal(h.button("Re-validate").disabled, false);
});

it("keeps the unknown intake result through a failed session read and its retry", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  let finish!: (response: Response) => void;
  const h = await mount(before, {
    post: async () => { throw new Error("Synthetic lost reply"); },
    read: async (count, url) => {
      if (url.includes("/commands/")) return Response.json({ state: "unavailable" });
      if (count === 1) return Response.json(before);
      if (count === 2) throw new Error("Synthetic private read detail");
      assert.equal(count, 3);
      return new Promise(resolve => { finish = resolve; });
    },
  });
  await flush(() => h.button("Re-validate").click());
  await h.render(true, 1);
  assert.match(h.host.textContent ?? "", /Could not read the latest session/u);
  assert.match(h.host.textContent ?? "", /It may or may not have been saved/u);
  assert.doesNotMatch(h.host.textContent ?? "", /Synthetic private read detail/u);
  const check = h.button("Check what happened");
  assert.equal(check.disabled, false);
  const retry = h.button("Retry reading the session");
  retry.focus();
  await flush(() => retry.click());
  assert.equal(document.activeElement?.matches("[data-intake-status]"), true);
  assert.match(h.host.textContent ?? "", /Reading the latest session/u);
  assert.match(h.host.textContent ?? "", /It may or may not have been saved/u);
  assert.equal(check.isConnected && check.disabled, true);
  assert.equal(h.button("Re-validate").disabled, true);
  await flush(() => {
    check.click();
    h.button("Re-validate").click();
  });
  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.filter(url => url.includes("/commands/")).length, 0);
  await flush(() => finish(Response.json(before)));

  assert.equal(check.disabled, false);
  assert.equal(h.button("Re-validate").disabled, true);
  assert.equal(h.host.textContent?.includes("Could not read the latest session"), false);
  assert.equal(h.readUrls.length, 3);
  assert.ok(h.readUrls.every(url => url === h.readUrls[0]));
  await flush(() => check.click());
  assert.match(h.host.textContent ?? "", /It may or may not have been saved/u);
  assert.equal(h.button("Check what happened").disabled, false);
  assert.equal(h.readUrls.filter(url => url.includes("/commands/")).length, 1);
  const sent = IntakeCommandRequestSchema.parse(h.calls[0]);
  assert.ok(h.readUrls.at(-1)?.endsWith(`/commands/${sent.commandId}`));
  assert.equal(h.calls.length, 1);
});

it("offers a session reload when intake validation was saved and superseded", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  const latest = { ...before, expectedVersion: before.expectedVersion + 2 };
  const h = await mount(before, {
    post: async request => {
      const { commandId } = IntakeCommandRequestSchema.parse(request);
      return Response.json({
        state: "applied",
        commandId,
        affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }],
      });
    },
    read: async count => Response.json(count === 1 ? before : latest),
  });
  await flush(() => h.button("Re-validate").click());
  assert.match(h.host.textContent ?? "", /Saved, but the session changed again/u);
  assert.equal(h.host.textContent?.includes("Check what happened"), false);
  assert.equal(h.button("Fix cell").disabled, true);
  assert.equal(h.button("Re-validate").disabled, true);
  await flush(() => h.button("Re-validate").click());
  assert.equal(h.calls.length, 1);
  await flush(() => h.button("Reload the session").click());
  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.length, 3);
  assert.ok(h.readUrls.every(url => url === h.readUrls[0]));
  assert.equal(h.button("Re-validate").disabled, false);
  assert.equal(h.button("Fix cell").disabled, false);
});

it("reports when intake validation was never sent and offers no receipt check", async () => {
  const h = await mount(FIXTURE_INTAKE_VALIDATED, { unbound: true });
  await flush(() => h.button("Re-validate").click());
  assert.match(h.host.textContent ?? "", /This step was not sent/u);
  assert.equal(h.host.textContent?.includes("Check what happened"), false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.readUrls.length, 1);
  assert.equal(h.button("Re-validate").disabled, false);
});
