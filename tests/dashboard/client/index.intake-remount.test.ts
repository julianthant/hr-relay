// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { formatTime } from "../../../src/dashboard/lib/date-format.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../src/models/intake/wire.js";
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
    await flush(() => h.button("Check rows again").click());
    const sent = IntakeCommandRequestSchema.parse(h.calls[0]);
    for (const open of [2, 3]) {
      await h.render(false);
      await h.render();
      assert.equal(h.host.querySelector('[data-intake-status] [role="status"]')?.textContent, "Waiting for Relay to answer…");
      assert.doesNotMatch(h.host.textContent ?? "", /could not be confirmed|No answer arrived|It may or may not have been saved/u);
      const check = h.button("Check what happened");
      await flush(() => {
        check.click();
        h.button("Check rows again").click();
      });
      assert.equal(check.disabled, true);
      assert.equal(h.button("Check rows again").disabled, true);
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
      assert.equal(h.button("Check rows again").disabled, true);
      assert.equal(h.button("Check what happened").disabled, false);
      await flush(() => h.button("Check what happened").click());
      assert.ok(h.readUrls.at(-1)?.endsWith(`/commands/${sent.commandId}`));
      assert.equal(h.readUrls.filter(url => url.includes("/commands/")).length, 1);
      assert.equal(h.button("Check rows again").disabled, true);
    } else {
      assert.equal(h.host.textContent?.includes("Check what happened"), false);
      assert.equal(h.button("Check rows again").disabled, false);
      if (settlement === "confirmed") {
        const review = [...h.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent?.includes("Review"));
        assert.ok(review);
        await flush(() => review.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
        assert.ok(h.host.textContent?.includes(`Checked ${formatTime(validatedAt)}`));
      } else {
        assert.match(h.host.textContent ?? "", /Relay refused this step/u);
      }
    }
    assert.equal(h.calls.length, 1);
  },
);

it.each(["newer read after command", "failed read after command", "failed read before command"])("preserves the reopen read with response order %s", async order => {
  const before = FIXTURE_INTAKE_VALIDATED;
  assert.ok(before.validation.state === "validated");
  const validatedAt = "2026-08-03T17:10:00.000Z";
  const reopenedAt = "2026-08-03T17:11:00.000Z";
  const confirmed = {
    ...before, expectedVersion: before.expectedVersion + 1, updatedAt: validatedAt,
    validation: { ...before.validation, validatedAt, readAt: validatedAt },
  };
  const reopened = {
    ...confirmed,
    expectedVersion: confirmed.expectedVersion + 1,
    updatedAt: reopenedAt,
    validation: { ...confirmed.validation, validatedAt: reopenedAt, readAt: reopenedAt },
  };
  let finishReadback!: (response: Response) => void;
  let finishOpenRead!: (response: Response) => void;
  let failOpenRead!: (error: Error) => void;
  const h = await mountIntakeWorkspace(before, {
    post: async body => {
      const { commandId } = IntakeCommandRequestSchema.parse(body);
      return Response.json({ state: "applied", commandId, affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }] });
    },
    read: async count => {
      if (count === 2) return new Promise(resolve => { finishReadback = resolve; });
      if (count === 3) return new Promise((resolve, reject) => {
        finishOpenRead = resolve;
        failOpenRead = reject;
      });
      return Response.json(count === 1 ? before : reopened);
    },
  });
  await flush(() => h.button("Check rows again").click());
  await h.render(false);
  await h.render();
  const status = () => h.host.querySelector('[data-intake-status] [role="status"]')?.textContent;
  const editingEnabled = () => [...h.host.querySelectorAll("button")].some(button => button.textContent?.trim() === "Check rows again" && !button.disabled);
  const fail = () => flush(() => failOpenRead(new Error("Synthetic reopen read failure")));
  assert.equal(status(), "Waiting for Relay to answer…");
  assert.equal(h.readUrls.length, 3);
  if (order === "failed read before command") await fail();
  await flush(() => finishReadback(Response.json(confirmed)));
  assert.equal(h.readUrls.length, 3);
  if (order !== "failed read before command") {
    const loading = h.host.querySelector('[role="status"][aria-label="Loading intake session"]');
    assert.equal(loading?.getAttribute("aria-busy"), "true", "command settlement replaced the pending reopen read");
    assert.equal(editingEnabled(), false, "editing opened before the reopen read settled");
  }
  if (order === "newer read after command") await flush(() => finishOpenRead(Response.json(reopened)));
  else {
    if (order === "failed read after command") await fail();
    assert.equal(status(), "Could not read the latest session.", "command readback hid the reopen failure");
    assert.equal(editingEnabled(), false, "editing opened while the reopen read had failed");
    assert.ok(!h.host.textContent?.includes(`Checked ${formatTime(validatedAt)}`));
    await flush(() => h.button("Retry reading the session").click());
  }
  assert.equal(h.button("Check rows again").disabled, false);
  assert.doesNotMatch(h.host.textContent ?? "", /Check what happened/u);
  await flush(() => h.button("Fix cell").click());
  const draft = h.host.querySelector<HTMLInputElement>('input[name="intake-corrected-value"]');
  assert.ok(draft);
  draft.focus();
  await flush(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(draft, "10456712");
    draft.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(draft.isConnected, true);
  assert.equal(draft.value, "10456712");
  assert.equal(document.activeElement === draft, true);
  assert.ok(h.host.textContent?.includes(`Checked ${formatTime(reopenedAt)}`));
  assert.equal(h.button("Check rows again").disabled, false);
  assert.equal(h.calls.length, 1);
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  assert.deepEqual(h.readUrls, Array<string>(order === "newer read after command" ? 3 : 4).fill(sessionUrl));
});

async function assertDayRequestOutcome(
  h: Awaited<ReturnType<typeof mountIntakeWorkspace>>,
  settlement: "confirmed" | "rejected" | "lost",
  commandId: string,
  validatedAt: string,
) {
  assert.equal(h.button("Check rows again").disabled, settlement === "lost");
  if (settlement === "confirmed") assert.ok(h.host.textContent?.includes(`Checked ${formatTime(validatedAt)}`));
  if (settlement === "rejected") assert.match(h.host.textContent ?? "", /Relay refused this step/u);
  if (settlement === "lost") {
    assert.match(h.host.textContent ?? "", /No answer arrived for this step/u);
    assert.match(h.host.textContent ?? "", /It may or may not have been saved/u);
    assert.equal(h.button("Check what happened").disabled, false);
    await flush(() => h.button("Check what happened").click());
    assert.ok(h.readUrls.at(-1)?.endsWith(`/commands/${commandId}`));
    assert.equal(h.button("Check rows again").disabled, true);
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
    await flush(() => h.button("Check rows again").click());
    const { commandId } = IntakeCommandRequestSchema.parse(h.calls[0]);
    assert.equal(h.host.querySelector('[data-intake-status] [role="status"]')?.textContent, "Waiting for Relay to answer…");
    assert.doesNotMatch(h.host.textContent ?? "", /could not be confirmed|No answer arrived|It may or may not have been saved/u);
    assert.equal(h.host.querySelector("[data-intake-problem]") === null, true);
    assert.equal(h.button("Check what happened").disabled, true);
    assert.equal(h.button("Check rows again").disabled, true);
    await h.render(true, 1);
    assert.equal(h.host.querySelector('[data-intake-status] [role="status"]')?.textContent, "Waiting for Relay to answer…");
    assert.doesNotMatch(h.host.textContent ?? "", /could not be confirmed|No answer arrived|It may or may not have been saved/u);
    const close = h.host.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    assert.ok(close);
    close.focus();
    assert.equal(h.button("Check rows again").disabled, true);
    assert.equal(h.button("Check what happened").disabled, true);
    assert.equal(h.readUrls.length, 2);

    await flush(() => {
      if (settlement === "lost") lose(new Error("Synthetic delivery loss"));
      else finish(Response.json(settlement === "rejected"
        ? { state: "rejected", commandId, code: "invalid-state", message: "Synthetic refusal." }
        : { state: "applied", commandId, affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }] }));
    });
    assert.equal(h.readUrls.length, settlement === "confirmed" ? 4 : 3);
    assert.equal(h.button("Check rows again").disabled, true);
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
  await flush(() => h.button("Check rows again").click());
  const { commandId } = IntakeCommandRequestSchema.parse(h.calls[0]);
  await h.render(true, 1);
  await flush(() => h.button("Check what happened").click());
  for (const reopen of [1, 2]) {
    await h.render(false, 1);
    await h.render(true, 1);
    assert.equal(h.host.querySelector('[data-intake-status] [role="status"]')?.textContent, "Waiting for Relay to answer…", `reopen ${reopen}`);
    assert.doesNotMatch(h.host.textContent ?? "", /could not be confirmed|No answer arrived|It may or may not have been saved/u);
    assert.equal(h.button("Check what happened").disabled, true);
    assert.equal(h.button("Check rows again").disabled, true);
  }
  await flush(() => finishCheck(Response.json({ state: "unavailable" })));
  assert.match(h.host.textContent ?? "", /No answer arrived for this step/u);
  assert.doesNotMatch(h.host.textContent ?? "", /Waiting for Relay to answer/u);
  assert.equal(h.button("Check what happened").disabled, false);
  assert.equal(h.button("Check rows again").disabled, true);
  assert.doesNotMatch(h.host.textContent ?? "", /This step was not sent|Nothing was saved/u);
  assert.deepEqual([h.readUrls.filter(url => url.endsWith(`/commands/${commandId}`)).length, h.readUrls.length], [1, 5]);
  assert.equal(h.calls.length, 1);
});

it("explains why Check cannot verify a lost reply after actor and authority replacement", async () => {
  let lose!: (error: Error) => void;
  const h = await mountIntakeWorkspace(FIXTURE_INTAKE_VALIDATED, {
    post: () => new Promise((_resolve, reject) => { lose = reject; }),
  });
  await flush(() => h.button("Check rows again").click());
  await h.render(true, 1, { actorId: "other-operator", nowIso: "2026-08-03T17:10:00.000Z" });
  assert.equal(h.button("Check what happened").disabled, true);
  assert.equal(h.button("Check rows again").disabled, true);
  await flush(() => lose(new Error("Synthetic delivery loss")));
  assert.equal(h.button("Check what happened").disabled, false);
  await flush(() => h.button("Check what happened").click());
  assert.match(h.host.textContent ?? "", /This dashboard session can’t check the earlier step/u);
  assert.match(h.host.textContent ?? "", /The step’s result is still unknown/u);
  assert.match(h.host.textContent ?? "", /ask for help verifying the result before repeating the step/u);
  assert.doesNotMatch(h.host.textContent ?? "", /This step was not sent|Nothing was saved/u);
  assert.equal(h.button("Check what happened").disabled, false);
  assert.equal(h.button("Check rows again").disabled, true);
  assert.ok(h.readUrls.every(url => !url.includes("/commands/")));
  assert.equal(h.calls.length, 1);
});

async function reopenDuringCorrectionCheck() {
  const before = FIXTURE_INTAKE_VALIDATED;
  const check = Promise.withResolvers<Response>();
  const reopen = Promise.withResolvers<Response>();
  let reload: IntakeSessionWire | Error | undefined;
  const h = await mountIntakeWorkspace(before, {
    post: async () => { throw new Error("Synthetic delivery loss"); },
    read: async (count, url) => {
      if (url.includes("/commands/")) {
        const request = IntakeCommandRequestSchema.parse(h.calls[0]);
        assert.ok(checked);
        return Response.json({ state: "recorded", request, appliedVersion: checked.expectedVersion,
          result: { state: "applied", commandId: request.commandId, affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }] } });
      }
      if (count === 1) return Response.json(before);
      if (count === 3) return check.promise;
      if (count === 4) return reopen.promise;
      assert.ok(reload);
      if (reload instanceof Error) throw reload;
      return Response.json(reload);
    },
  });
  await flush(() => h.button("Fix cell").click());
  const input = h.host.querySelector<HTMLInputElement>('input[name="intake-corrected-value"]');
  assert.ok(input);
  await flush(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "10456712");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(() => h.button("Save and recheck").click());
  const request = IntakeCommandRequestSchema.parse(h.calls[0]);
  assert.ok(request.type === "correct-intake-row");
  const correctedAt = "2026-08-03T17:10:00.000Z";
  const checked = IntakeSessionWireSchema.parse({
    ...before, expectedVersion: before.expectedVersion + 1, updatedAt: correctedAt, state: "mapping",
    validation: { state: "none" }, reviewBinding: undefined, corrections: [{ ...request.payload, correctedAt }],
  });
  await flush(() => h.button("Check what happened").click());
  await h.render(false);
  await h.render();
  assert.equal(h.button("Check what happened").disabled, true);
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  assert.deepEqual(h.readUrls, [sessionUrl, `${sessionUrl}/commands/${request.commandId}`, sessionUrl, sessionUrl]);
  return { h, checked, check, reopen, sessionUrl, serveReload: (response: IntakeSessionWire | Error) => { reload = response; } };
}

it.each([[true, false], [false, false], [true, true], [false, true]] as const)("blocks conflicting correction reads across stale retries (Check first: %s, higher recovery: %s)", async (checkFirst, higher) => {
  const { h, checked, check, reopen, sessionUrl, serveReload } = await reopenDuringCorrectionCheck();
  const contradictory = IntakeSessionWireSchema.parse({ ...checked, corrections: [], rowCount: checked.rowCount + 1 });
  const finishCheck = () => flush(() => check.resolve(Response.json(checked)));
  if (checkFirst) await finishCheck();
  await flush(() => reopen.resolve(Response.json(contradictory)));
  if (!checkFirst) {
    assert.equal(h.button("Check rows").disabled, true);
    await finishCheck();
  }
  const status = () => h.host.querySelector('[data-intake-status] [role="status"]')?.textContent;
  assert.equal(status(), "Could not read the latest session.");
  assert.match(h.host.textContent ?? "", new RegExp(`(?<!\\d)${checked.rowCount} rows read\\b`, "u"));
  assert.equal(h.button("Check rows").disabled, true);
  const stale = FIXTURE_INTAKE_VALIDATED;
  for (const response of [stale, contradictory, new Error("Synthetic Retry failure"), stale]) {
    serveReload(response);
    await flush(() => h.button("Retry reading the session").click());
    assert.equal(h.button("Check rows").disabled, true);
    assert.equal(status(), "Could not read the latest session.");
    assert.match(h.host.textContent ?? "", new RegExp(`(?<!\\d)${checked.rowCount} rows read\\b`, "u"));
  }
  serveReload(stale);
  await h.render(false);
  await h.render();
  assert.equal(h.button("Check rows").disabled, true);
  assert.equal(status(), "Could not read the latest session.");
  const fresh = IntakeSessionWireSchema.parse({ ...(higher ? contradictory : checked),
    expectedVersion: checked.expectedVersion + Number(higher), rowCount: checked.rowCount + 2 });
  serveReload(fresh);
  await flush(() => h.button("Retry reading the session").click());
  assert.equal(h.button("Check rows").disabled, false);
  assert.equal(status(), "");
  assert.match(h.host.textContent ?? "", new RegExp(`(?<!\\d)${fresh.rowCount} rows read\\b`, "u"));
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.readUrls.slice(4), Array<string>(6).fill(sessionUrl));
});

it("accepts same-version correction reads with different fetched overlays", async () => {
  const { h, checked, check, reopen } = await reopenDuringCorrectionCheck();
  await flush(() => check.resolve(Response.json(checked)));
  await flush(() => reopen.resolve(Response.json({ ...checked, rowCount: checked.rowCount + 1, suggestions: [] })));
  assert.equal(h.button("Check rows").disabled, false);
  assert.match(h.host.textContent ?? "", new RegExp(`(?<!\\d)${checked.rowCount + 1} rows read\\b`, "u"));
  assert.equal(h.readUrls.length, 4);
  assert.equal(h.calls.length, 1);
});
