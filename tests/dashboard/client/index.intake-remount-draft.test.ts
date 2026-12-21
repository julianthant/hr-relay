// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { formatTime } from "../../../src/dashboard/lib/date-format.js";
import { IntakeCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { FIXTURE_INTAKE_VALIDATED } from "../../support/fixtures/dashboard/fixture-intake.js";
import { flush, mountIntakeWorkspace, unmountIntakeWorkspace } from "../../support/helpers/dashboard/intake-workspace.js";

afterEach(unmountIntakeWorkspace);

function assertReadLocked(findButton: (text: string) => HTMLButtonElement | undefined): void {
  assert.equal(findButton("Re-validate")?.disabled ?? true, true);
  assert.equal(findButton("Save and recheck")?.disabled ?? true, true);
}

it("keeps confirmed validation and a new draft when the reopened workspace read fails after settlement", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  assert.ok(before.validation.state === "validated");
  const validatedAt = "2026-08-03T17:10:00.000Z";
  const latest = {
    ...before,
    expectedVersion: before.expectedVersion + 1,
    updatedAt: validatedAt,
    validation: { ...before.validation, validatedAt, readAt: validatedAt },
  };
  const dispatch = Promise.withResolvers<Response>();
  const reopen = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<Response>();
  const h = await mountIntakeWorkspace(before, {
    post: () => dispatch.promise,
    read: async count => {
      if (count === 1) return Response.json(before);
      if (count === 2) return reopen.promise;
      if (count === 3) return Response.json(latest);
      assert.equal(count, 4);
      return retry.promise;
    },
  });
  await flush(() => h.button("Re-validate").click());
  const { commandId } = IntakeCommandRequestSchema.parse(h.calls[0]);
  await h.render(false);
  await h.render();
  assert.equal(h.button("Check what happened").disabled, true);
  await flush(() => dispatch.resolve(Response.json({
    state: "applied", commandId, affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }],
  })));
  assert.equal(h.readUrls.length, 3);

  const findButton = (text: string) => [...h.host.querySelectorAll("button")].find(button => button.textContent?.trim() === text);
  const findDraft = () => h.host.querySelector<HTMLInputElement>('input[name="intake-corrected-value"]');
  const draftValue = "10456712";
  await flush(() => findButton("Fix cell")?.click());
  const draft = findDraft();
  if (draft !== null) {
    draft.focus();
    await flush(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(draft, draftValue);
      draft.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const draftState = () => ({
    connected: draft !== null && draft.isConnected && findDraft() === draft,
    value: draft?.value,
    focused: draft !== null && document.activeElement === draft,
  });
  const inFlight = draftState();
  assertReadLocked(findButton);
  const loading = () => h.host.querySelector('[role="status"][aria-label="Loading intake session"]');
  assert.equal(loading()?.getAttribute("aria-busy"), "true");
  assert.ok(!h.host.textContent?.includes(`validated ${formatTime(validatedAt)}`));

  await flush(() => reopen.reject(new Error("Synthetic reopen read failure")));
  assert.match(h.host.textContent ?? "", /Could not read the latest session/u);
  const refused = draftState();
  assertReadLocked(findButton);
  assert.equal(loading(), null);
  assert.ok(!h.host.textContent?.includes(`validated ${formatTime(validatedAt)}`));

  await flush(() => h.button("Retry reading the session").click());
  assertReadLocked(findButton);
  const recovering = draftState();
  await flush(() => retry.resolve(Response.json(latest)));
  assert.equal(h.button("Re-validate").disabled, false);
  assert.ok(h.host.textContent?.includes(`validated ${formatTime(validatedAt)}`));
  assert.equal(h.calls.length, 1);
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  assert.deepEqual(h.readUrls, Array<string>(4).fill(sessionUrl));
  const expected = { connected: true, value: draftValue, focused: true };
  assert.deepEqual({ inFlight, refused, recovering, recovered: draftState() }, {
    inFlight: expected, refused: expected, recovering: expected, recovered: expected,
  });
});
