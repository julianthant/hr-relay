// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { formatTime } from "../../../src/dashboard/lib/date-format.js";
import { IntakeCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { FIXTURE_INTAKE_VALIDATED } from "../../support/fixtures/dashboard/fixture-intake.js";
import { flush, mountIntakeWorkspace, unmountIntakeWorkspace } from "../../support/helpers/dashboard/intake-workspace.js";

afterEach(unmountIntakeWorkspace);

it.each(["confirmed", "rejected", "failed readback"] as const)(
  "observes %s from the same validation after two in-flight reopens",
  async (settlement) => {
    const before = FIXTURE_INTAKE_VALIDATED;
    assert.ok(before.validation.state === "validated");
    const validatedAt = "2026-08-03T17:10:00.000Z";
    const latest = {
      ...before,
      expectedVersion: before.expectedVersion + 1,
      updatedAt: validatedAt,
      validation: { ...before.validation, validatedAt, readAt: validatedAt },
    };
    let finish!: (response: Response) => void;
    const h = await mountIntakeWorkspace(before, {
      post: async () => new Promise(resolve => { finish = resolve; }),
      read: async (count, url) => {
        if (url.includes("/commands/")) return Response.json({ state: "unavailable" });
        if (count <= 3) return Response.json(before);
        if (settlement === "failed readback") throw new Error("Synthetic readback failure");
        return Response.json(latest);
      },
    });
    await flush(() => h.button("Re-validate").click());
    const sent = IntakeCommandRequestSchema.parse(h.calls[0]);
    for (const open of [2, 3]) {
      await h.render(false);
      await h.render();
      assert.equal(h.host.querySelector('[data-intake-status] [role="status"]')?.textContent, "Waiting for Relay to answer…");
      assert.doesNotMatch(h.host.textContent ?? "", /could not be confirmed|No answer arrived|It may or may not have been saved/u);
      const check = h.button("Check what happened");
      await flush(() => {
        check.click();
        h.button("Re-validate").click();
      });
      assert.equal(check.disabled, true);
      assert.equal(h.button("Re-validate").disabled, true);
      assert.equal(h.calls.length, 1);
      assert.equal(h.readUrls.length, open);
      assert.ok(h.readUrls.every(url => !url.includes("/commands/")));
    }

    const mapping = h.host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="false"]');
    assert.ok(mapping);
    await flush(() => mapping.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
    assert.equal(mapping.getAttribute("aria-selected"), "true");
    const close = h.host.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    assert.ok(close);
    close.focus();
    const reply = settlement === "rejected"
      ? { state: "rejected", commandId: sent.commandId, code: "invalid-state", message: "Synthetic refusal." }
      : { state: "applied", commandId: sent.commandId, affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }] };
    await flush(() => finish(Response.json(reply)));

    assert.doesNotMatch(h.host.textContent ?? "", /Waiting for Relay to answer/u);
    assert.equal(document.activeElement === close, true);
    assert.equal(mapping.getAttribute("aria-selected"), "true");
    assert.doesNotMatch(h.host.textContent ?? "", /This step was not sent/u);
    assert.ok(h.readUrls.every(url => !url.includes("/commands/")));
    if (settlement === "failed readback") {
      assert.match(h.host.textContent ?? "", /Relay’s answer could not be confirmed/u);
      assert.equal(h.button("Re-validate").disabled, true);
      assert.equal(h.button("Check what happened").disabled, false);
      await flush(() => h.button("Check what happened").click());
      assert.ok(h.readUrls.at(-1)?.endsWith(`/commands/${sent.commandId}`));
      assert.equal(h.readUrls.filter(url => url.includes("/commands/")).length, 1);
      assert.equal(h.button("Re-validate").disabled, true);
    } else {
      assert.equal(h.host.textContent?.includes("Check what happened"), false);
      assert.equal(h.button("Re-validate").disabled, false);
      if (settlement === "confirmed") {
        const review = [...h.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent?.includes("Review"));
        assert.ok(review);
        await flush(() => review.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
        assert.ok(h.host.textContent?.includes(`validated ${formatTime(validatedAt)}`));
      } else {
        assert.match(h.host.textContent ?? "", /Relay refused this step/u);
      }
    }
    assert.equal(h.calls.length, 1);
  },
);

it("keeps confirmed validation and a new draft when the reopened workspace read fails after settlement", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  assert.ok(before.validation.state === "validated");
  const validatedAt = "2026-08-03T17:10:00.000Z";
  const latest = {
    ...before, expectedVersion: before.expectedVersion + 1, updatedAt: validatedAt,
    validation: { ...before.validation, validatedAt, readAt: validatedAt },
  };
  let finish!: (response: Response) => void;
  let failOpenRead!: (error: Error) => void;
  const h = await mountIntakeWorkspace(before, {
    post: async () => new Promise(resolve => { finish = resolve; }),
    read: async count => {
      if (count === 2) return new Promise((_resolve, reject) => { failOpenRead = reject; });
      return Response.json(count === 1 ? before : latest);
    },
  });
  await flush(() => h.button("Re-validate").click());
  const { commandId } = IntakeCommandRequestSchema.parse(h.calls[0]);
  await h.render(false);
  await h.render();
  await flush(() => finish(Response.json({
    state: "applied", commandId, affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }],
  })));
  assert.equal(h.button("Re-validate").disabled, false);
  await flush(() => h.button("Fix cell").click());
  const draft = h.host.querySelector<HTMLInputElement>('input[name="intake-corrected-value"]');
  assert.ok(draft);
  draft.focus();
  await flush(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(draft, "10456712");
    draft.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(() => failOpenRead(new Error("Synthetic reopen read failure")));
  assert.equal(draft.isConnected, true);
  assert.equal(draft.value, "10456712");
  assert.equal(document.activeElement === draft, true);
  assert.ok(h.host.textContent?.includes(`validated ${formatTime(validatedAt)}`));
  assert.equal(h.button("Re-validate").disabled, false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.length, 3);
});

async function assertDayRequestOutcome(
  h: Awaited<ReturnType<typeof mountIntakeWorkspace>>,
  settlement: "confirmed" | "rejected" | "lost",
  commandId: string,
  validatedAt: string,
) {
  assert.equal(h.button("Re-validate").disabled, settlement === "lost");
  if (settlement === "confirmed") assert.ok(h.host.textContent?.includes(`validated ${formatTime(validatedAt)}`));
  if (settlement === "rejected") assert.match(h.host.textContent ?? "", /Relay refused this step/u);
  if (settlement === "lost") {
    assert.match(h.host.textContent ?? "", /No answer arrived for this step/u);
    assert.match(h.host.textContent ?? "", /It may or may not have been saved/u);
    assert.equal(h.button("Check what happened").disabled, false);
    await flush(() => h.button("Check what happened").click());
    assert.ok(h.readUrls.at(-1)?.endsWith(`/commands/${commandId}`));
    assert.equal(h.button("Re-validate").disabled, true);
    assert.equal(h.button("Check what happened").disabled, false);
  } else {
    assert.equal(h.host.textContent?.includes("Check what happened"), false);
  }
  assert.doesNotMatch(h.host.textContent ?? "", /This step was not sent/u);
  assert.equal(h.calls.length, 1);
}

it.each(["confirmed", "rejected", "lost"] as const)(
  "releases the pending validation controls after a day request change and a %s reply",
  async settlement => {
    const before = FIXTURE_INTAKE_VALIDATED;
    assert.ok(before.validation.state === "validated");
    const validatedAt = "2026-08-03T17:10:00.000Z";
    const latest = {
      ...before,
      expectedVersion: before.expectedVersion + 1,
      updatedAt: validatedAt,
      validation: { ...before.validation, validatedAt, readAt: validatedAt },
    };
    let finish!: (response: Response) => void;
    let lose!: (error: Error) => void;
    let finishRefresh!: (response: Response) => void;
    const h = await mountIntakeWorkspace(before, {
      post: () => new Promise((resolve, reject) => {
        finish = resolve;
        lose = reject;
      }),
      read: async (count, url) => {
        if (url.includes("/commands/")) return Response.json({ state: "unavailable" });
        if (count <= 2) return Response.json(before);
        if (count === 3 && settlement === "confirmed") return Response.json(latest);
        return new Promise(resolve => { finishRefresh = resolve; });
      },
    });
    await flush(() => h.button("Re-validate").click());
    const { commandId } = IntakeCommandRequestSchema.parse(h.calls[0]);
    assert.equal(h.host.querySelector('[data-intake-status] [role="status"]')?.textContent, "Waiting for Relay to answer…");
    assert.doesNotMatch(h.host.textContent ?? "", /could not be confirmed|No answer arrived|It may or may not have been saved/u);
    assert.equal(h.host.querySelector("[data-intake-problem]") === null, true);
    assert.equal(h.button("Check what happened").disabled, true);
    assert.equal(h.button("Re-validate").disabled, true);
    await h.render(true, 1);
    assert.equal(h.host.querySelector('[data-intake-status] [role="status"]')?.textContent, "Waiting for Relay to answer…");
    assert.doesNotMatch(h.host.textContent ?? "", /could not be confirmed|No answer arrived|It may or may not have been saved/u);
    const close = h.host.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    assert.ok(close);
    close.focus();
    assert.equal(h.button("Re-validate").disabled, true);
    assert.equal(h.button("Check what happened").disabled, true);
    assert.equal(h.readUrls.length, 2);

    await flush(() => {
      if (settlement === "lost") lose(new Error("Synthetic delivery loss"));
      else finish(Response.json(settlement === "rejected"
        ? { state: "rejected", commandId, code: "invalid-state", message: "Synthetic refusal." }
        : { state: "applied", commandId, affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }] }));
    });
    assert.equal(h.readUrls.length, settlement === "confirmed" ? 4 : 3);
    assert.equal(h.button("Re-validate").disabled, true);
    if (settlement === "lost") assert.equal(h.button("Check what happened").disabled, true);
    await flush(() => finishRefresh(Response.json(settlement === "confirmed" ? latest : before)));

    assert.doesNotMatch(h.host.textContent ?? "", /Waiting for Relay to answer/u);
    assert.equal(document.activeElement === close, true);
    assert.ok(h.readUrls.every(url => !url.includes("/commands/")));
    await assertDayRequestOutcome(h, settlement, commandId, validatedAt);
  },
);

it("releases Check after reopening during a receipt read started on a new day request", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  let finishCheck!: (response: Response) => void;
  const h = await mountIntakeWorkspace(before, {
    post: async () => { throw new Error("Synthetic delivery loss"); },
    read: async (_count, url) => url.includes("/commands/")
      ? new Promise(resolve => { finishCheck = resolve; }) : Response.json(before),
  });
  await flush(() => h.button("Re-validate").click());
  const { commandId } = IntakeCommandRequestSchema.parse(h.calls[0]);
  await h.render(true, 1);
  await flush(() => h.button("Check what happened").click());
  for (const reopen of [1, 2]) {
    await h.render(false, 1);
    await h.render(true, 1);
    assert.equal(h.host.querySelector('[data-intake-status] [role="status"]')?.textContent, "Waiting for Relay to answer…", `reopen ${reopen}`);
    assert.doesNotMatch(h.host.textContent ?? "", /could not be confirmed|No answer arrived|It may or may not have been saved/u);
    assert.equal(h.button("Check what happened").disabled, true);
    assert.equal(h.button("Re-validate").disabled, true);
  }
  await flush(() => finishCheck(Response.json({ state: "unavailable" })));
  assert.match(h.host.textContent ?? "", /No answer arrived for this step/u);
  assert.doesNotMatch(h.host.textContent ?? "", /Waiting for Relay to answer/u);
  assert.equal(h.button("Check what happened").disabled, false);
  assert.equal(h.button("Re-validate").disabled, true);
  assert.doesNotMatch(h.host.textContent ?? "", /This step was not sent|Nothing was saved/u);
  assert.equal(h.readUrls.filter(url => url.endsWith(`/commands/${commandId}`)).length, 1);
  assert.equal(h.calls.length, 1);
});

it("explains why Check cannot verify a lost reply after actor and authority replacement", async () => {
  let lose!: (error: Error) => void;
  const h = await mountIntakeWorkspace(FIXTURE_INTAKE_VALIDATED, {
    post: () => new Promise((_resolve, reject) => { lose = reject; }),
  });
  await flush(() => h.button("Re-validate").click());
  await h.render(true, 1, { actorId: "other-operator", nowIso: "2026-08-03T17:10:00.000Z" });
  assert.equal(h.button("Check what happened").disabled, true);
  assert.equal(h.button("Re-validate").disabled, true);
  await flush(() => lose(new Error("Synthetic delivery loss")));
  assert.equal(h.button("Check what happened").disabled, false);
  await flush(() => h.button("Check what happened").click());
  assert.match(h.host.textContent ?? "", /This dashboard session can’t check the earlier step/u);
  assert.match(h.host.textContent ?? "", /The step’s result is still unknown/u);
  assert.match(h.host.textContent ?? "", /ask for help verifying the result before repeating the step/u);
  assert.doesNotMatch(h.host.textContent ?? "", /This step was not sent|Nothing was saved/u);
  assert.equal(h.button("Check what happened").disabled, false);
  assert.equal(h.button("Re-validate").disabled, true);
  assert.ok(h.readUrls.every(url => !url.includes("/commands/")));
  assert.equal(h.calls.length, 1);
});
