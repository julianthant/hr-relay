// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach,it } from "vitest";
import { IntakeCommandResultWireSchema } from "../../../src/models/dashboard/workbooks.js";
import { IntakeCommandRequestSchema, CommandResultSchema } from "../../../src/rules/commands/commands.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { DashboardDayWireSchema } from "../../../src/models/dashboard/projection.js";
import { FIXTURE_INTAKE_MANIFEST, FIXTURE_INTAKE_VALIDATED } from "../../support/fixtures/dashboard/fixture-intake.js";
import { createIntakeAuthority } from "../../support/fixtures/dashboard/fixture-intake-authority.js";
import { INTAKE_FIXTURE_WORKFLOW_ID } from "../../support/fixtures/intake-workflow-fixture.js";

import { flush, mountIntakeWorkspace as mount, unmountIntakeWorkspace } from "../../support/helpers/dashboard/intake-workspace.js";

const authorities: Awaited<ReturnType<typeof createIntakeAuthority>>[] = [];
afterEach(async () => {
  await unmountIntakeWorkspace();
  for (const authority of authorities.splice(0)) await authority.close();
});

it("asks for the rejected rows to be read before Start, even when every one is settled", async () => {
  if (FIXTURE_INTAKE_VALIDATED.validation.state !== "validated") throw new Error("fixture validation absent");
  const h = await mount({ ...readyWire(), validation: { ...FIXTURE_INTAKE_VALIDATED.validation, unresolvedRows: [] } });
  assert.equal(h.button("Continue").disabled, true);
  await h.step("Start");
  assert.match(h.host.textContent ?? "", /Rejected rows not read/u);
  await h.step("Rows");
  await h.tick("I have read");
  await flush(() => h.button("Continue").click());
  assert.equal(h.button("Start 3 runs").disabled, true);
  await h.tick("I confirm");
  assert.equal(h.button("Start 3 runs").disabled, false);
});
it("zero valid rows stay blocked even without rejection history", async () => {
  if (FIXTURE_INTAKE_VALIDATED.validation.state !== "validated") throw new Error("fixture validation absent");
  const h = await mount({ ...readyWire(), validation: { ...FIXTURE_INTAKE_VALIDATED.validation, validRows: 0, unresolvedRows: [], rejected: [], excluded: [] } });
  assert.equal(h.button("Continue").disabled, true);
  await h.step("Start");
  assert.equal(h.button("Start 0 runs").disabled, true);
});
it("a failed correction preserves the editor draft", async () => {
  const h = await mount();
  await flush(() => h.button("Fix").click());
  const input = h.host.querySelector<HTMLInputElement>('input[name="intake-corrected-value"]'); assert.ok(input);
  await flush(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "10456712"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await flush(() => h.button("Save").click());
  assert.equal(h.calls.length, 1); assert.equal(input.value, "10456712"); assert.equal(input.isConnected, true);
});

it("retries an unreadable initial session without reopening the workspace", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  const h = await mount(before, {
    read: async count => {
      if (count === 1) throw new Error("Synthetic initial read failure");
      return Response.json(before);
    },
  });
  assert.match(h.host.textContent ?? "", /Could not read the latest session/u);
  assert.equal(h.button("Retry reading the session").disabled, false);
  await flush(() => h.button("Retry reading the session").click());
  assert.equal(h.readUrls.length, 2);
  assert.equal(h.readUrls[1], h.readUrls[0]);
  assert.equal(h.calls.length, 0);
  assert.equal(h.button("Check rows again").disabled, false);
  assert.doesNotMatch(h.host.textContent ?? "", /Could not read the latest session/u);
});

it.each([false, true])("retries a failed conflict read with the correction draft intact and manual focus=%s", async (moveFocus) => {
  const before = FIXTURE_INTAKE_VALIDATED;
  const latest = { ...before, expectedVersion: before.expectedVersion + 2 };
  let fail!: (cause: Error) => void;
  let finish!: (response: Response) => void;
  const h = await mount(before, {
    post: async request => {
      const { commandId } = IntakeCommandRequestSchema.parse(request);
      return Response.json({ state: "conflict", commandId, currentVersion: latest.expectedVersion, message: "Synthetic conflict." });
    },
    read: async count => {
      if (count === 1) return Response.json(before);
      if (count === 2) return new Promise((_resolve, reject) => { fail = reject; });
      assert.equal(count, 3);
      return new Promise(resolve => { finish = resolve; });
    },
  });
  const holder = h.host.querySelector<HTMLElement>("[data-intake-status]");
  const status = holder?.querySelector('[role="status"]');
  const close = h.host.querySelector<HTMLElement>('button[aria-label="Close"]');
  assert.ok(holder && status && close);
  const press = async (button: HTMLButtonElement) => {
    button.focus();
    await flush(() => button.click());
  };
  await press(h.button("Fix"));
  const input = h.host.querySelector<HTMLInputElement>('input[name="intake-corrected-value"]');
  assert.ok(input);
  await flush(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "10456712");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = h.button("Save");
  await press(save);
  assert.equal(save.disabled, true);
  assert.equal(h.button("Check rows again").disabled, true);
  await flush(() => {
    save.click();
    h.button("Check rows again").click();
  });
  assert.equal(h.calls.length, 1);
  await press(h.button("Reload the session"));
  assert.equal(document.activeElement === holder, true);
  if (moveFocus) close.focus();
  await flush(() => fail(new Error("Synthetic read failure")));
  assert.equal(holder.querySelector('[role="status"]') === status, true);
  assert.match(status.textContent ?? "", /Could not read the latest session/u);
  assert.equal(document.activeElement === (moveFocus ? close : holder), true);
  assert.equal(input.isConnected, true);
  assert.equal(input.value, "10456712");
  assert.equal(input.disabled, true);
  assert.equal(save.disabled, true);
  const validate = h.button("Check rows again");
  assert.equal(validate.disabled, true);
  await flush(() => {
    save.click();
    validate.click();
  });
  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.length, 2);

  await press(h.button("Retry reading the session"));
  assert.equal(document.activeElement === holder, true);
  assert.equal(input.isConnected && input.disabled && save.disabled, true);
  assert.match(status.textContent ?? "", /Reading the latest session/u);
  if (moveFocus) close.focus();
  await flush(() => finish(Response.json(latest)));
  assert.equal(status.textContent, "");
  assert.equal(input.isConnected, true);
  assert.equal(input.value, "10456712");
  assert.equal(input.disabled, false);
  assert.equal(save.disabled, false);
  assert.equal(validate.disabled, false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.length, 3);
  assert.ok(h.readUrls.every(url => url === h.readUrls[0]));
  assert.equal(document.activeElement === (moveFocus ? close : h.host.querySelector('[role="tab"][aria-selected="true"]')), true);
});

function readyWire() {
  if (FIXTURE_INTAKE_VALIDATED.validation.state !== "validated") throw new Error("fixture validation absent");
  return {
    ...FIXTURE_INTAKE_VALIDATED, reservedManifestId: FIXTURE_INTAKE_MANIFEST.intakeManifestId, reviewBinding: FingerprintSchema.parse("a".repeat(64)),
    validation: { ...FIXTURE_INTAKE_VALIDATED.validation, unresolvedRows: [], rejected: [], validRows: 2 },
  };
}
async function readyAuthority() {
  const authority = await createIntakeAuthority(); authorities.push(authority);
  const uploaded = await authority.intake.upload({ workflow: INTAKE_FIXTURE_WORKFLOW_ID, fileName: "synthetic.csv", mediaType: "text/csv",
    bytes: Uint8Array.from(new TextEncoder().encode("Employee ID#,Effective Date,Dept\n10456712,07/01/2026,Housing\n10998801,07/01/2026,Student Affairs\n")) });
  if (uploaded.state === "refused") throw new Error(uploaded.message);
  assert.equal(uploaded.state, "created");
  let session = uploaded.session;
  for (const [targetFieldId, column] of [["emplId", 0], ["effectiveDate", 1]] as const) {
    const result = CommandResultSchema.parse(await (await authority.post(authority.request(session, "confirm-intake-mapping", {
      targetFieldId, sourceColumnId: session.columns[column].sourceColumnId, headerFingerprint: session.headerFingerprint,
    }))).json());
    assert.equal(result.state, "applied"); session = await authority.intake.read(session.intakeSessionId);
  }
  const result = CommandResultSchema.parse(await (await authority.post(authority.request(session, "validate-intake"))).json());
  assert.equal(result.state, "applied");
  return { authority, wire: await authority.intake.read(session.intakeSessionId) };
}
async function confirm(h: Awaited<ReturnType<typeof mount>>) {
  await h.step("Start");
  await h.tick("I confirm");
}
it("requires explicit confirmation, then guards duplicate clicks and reads the exact receipt after a lost reply", async () => {
  const { authority, wire } = await readyAuthority();
  const h = await mount(wire, { nowIso: authority.clock.now().toISOString(), post: async (request, n) => {
    const response = await authority.post(request);
    if (n === 1) throw new Error("lost response");
    return response;
  }, read: async (_count, url) => authority.app.request(url) });
  await h.step("Start");
  assert.equal(h.button("Start 2 runs").disabled, true);
  await confirm(h);
  assert.equal(h.button("Start 2 runs").disabled, false);
  await flush(() => { h.button("Start 2 runs").click(); h.button("Start 2 runs").click(); });
  assert.equal(h.calls.length, 1); assert.equal(h.button("Start 2 runs").disabled, true);
  const minted = authority.mintedIds;
  authority.clock.advanceWall(5_000);
  assert.ok(h.host.textContent?.includes("No answer arrived for this step"));
  await flush(() => h.button("Check what happened").click());
  assert.equal(h.calls.length, 1);
  assert.equal(h.bodies.length, 1); assert.deepEqual(authority.mintedIds, minted);
  assert.equal(h.host.textContent?.includes("Check what happened"), false);
  assert.equal(h.enqueued, 0); await flush(() => h.button("Show the runs").click()); assert.equal(h.enqueued, 1);
});
it("after an applied response, recovery reads the exact journaled command and rereads its session and day without duplicate effects", async () => {
  const { authority, wire } = await readyAuthority();
  const replies: unknown[] = [];
  const h = await mount(wire, { nowIso: authority.clock.now().toISOString(), post: async request => {
    const response = await authority.post(request); replies.push(await response.clone().json()); return response;
  }, read: async (count, url) => count === 2 ? Promise.reject(new Error("readback failed")) : authority.app.request(url) });
  await confirm(h); await flush(() => h.button("Start 2 runs").click()); assert.equal(h.calls.length, 1);
  assert.equal(CommandResultSchema.parse(replies[0]).state, "applied");
  assert.ok(h.host.textContent?.includes("Relay’s answer could not be confirmed"));
  assert.doesNotMatch(h.host.textContent ?? "", /outcome is uncertain/u);
  assert.equal(h.button("Check what happened").disabled, false);
  assert.equal(h.enqueued, 0);
  const committed = await authority.intake.read(wire.intakeSessionId); const minted = authority.mintedIds;
  assert.ok(committed.manifest); assert.equal(committed.expectedVersion, wire.expectedVersion + 1);
  await flush(() => h.button("Check what happened").click());
  assert.equal(h.calls.length, 1);
  assert.equal(h.bodies.length, 1);
  const receiptUrl = h.readUrls.find(url => url.includes("/commands/")); assert.ok(receiptUrl);
  const receipt = IntakeCommandResultWireSchema.parse(await (await authority.app.request(receiptUrl)).json());
  assert.equal(receipt.state, "recorded");
  if (receipt.state !== "recorded") throw new Error("durable receipt missing");
  assert.deepEqual(receipt.request, { ...IntakeCommandRequestSchema.parse(h.calls[0]), requestedAt: receipt.request.requestedAt }); assert.deepEqual(receipt.result, replies[0]);
  assert.deepEqual(await authority.intake.read(wire.intakeSessionId), committed); assert.deepEqual(authority.mintedIds, minted);
  const sessionUrl = `http://intake.test/api/v1/intake/${wire.intakeSessionId}`;
  const dayUrl = `http://intake.test/api/v1/dashboard?day=${committed.manifest.createdAt.slice(0, 10)}`;
  assert.deepEqual(h.readUrls, [sessionUrl, sessionUrl, receiptUrl, sessionUrl, dayUrl]);
  const day = DashboardDayWireSchema.parse(await (await authority.app.request(dayUrl)).json());
  const reply = receipt.result; assert.equal(reply.state, "applied");
  if (reply.state !== "applied") throw new Error("receipt lacked applied result");
  const runIds = reply.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : []);
  assert.equal(runIds.length, 2); assert.deepEqual(day.queueSurfaces.map(row => row.runId).sort(), [...runIds].sort());
  assert.equal(committed.intakeSessionId, wire.intakeSessionId); assert.equal(committed.manifest.manifestId, wire.reservedManifestId);
  assert.equal(day.day, committed.manifest.createdAt.slice(0, 10));
  assert.deepEqual(day.queueSurfaces.map(row => row.itemId).sort(), committed.manifest.validRows.map(row => row.itemId).sort());
  for (const row of day.queueSurfaces) {
    assert.equal(row.session.state, "present");
    if (row.session.state !== "present") throw new Error("queued intake run lacked its session relationship");
    assert.deepEqual(row.session.origin, { kind: "intake-manifest", intakeManifestId: committed.manifest.manifestId, actorId: "local-operator" });
  }
  assert.equal(new Set(day.queueSurfaces.flatMap(row => row.session.state === "present" ? [row.session.sessionId] : [])).size, 1);
  assert.equal(h.host.textContent?.includes("Check what happened"), false);
  assert.equal(h.enqueued, 0); await flush(() => h.button("Show the runs").click()); assert.equal(h.enqueued, 1);
});
it("a served required target without a binding stays visible and blocks Start", async () => {
  const base = readyWire(); const target = base.targets[0];
  const h = await mount({ ...base, targets: [{ ...target, required: true }], bindings: [], constants: [] });
  await h.step("Start");
  assert.ok(h.host.textContent?.includes(`${target.label} has no matched column`));
  assert.equal(h.button("Start 2 runs").disabled, true);
});

it("rejection row actions name their row and Cancel returns focus to the opener", async () => {
  const h = await mount();
  const fix = h.host.querySelector<HTMLButtonElement>('button[aria-label^="Fix row "]');
  assert.ok(fix, "Fix must name its row");
  await flush(() => fix.click());
  await flush(() => h.button("Cancel").click());
  assert.equal(document.activeElement === fix, true);
  const exclude = h.host.querySelector<HTMLButtonElement>('button[aria-label^="Exclude row "]'); assert.ok(exclude, "Exclude must name its row");
  await flush(() => exclude.click());
  await flush(() => h.button("Cancel").click());
  assert.equal(document.activeElement === exclude, true);
});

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
      return Response.json({ state: "recorded", appliedVersion: latest.expectedVersion, request: sent, result });
    },
  });
  await flush(() => h.button("Check rows again").click());
  assert.equal(h.calls.length, 1);
  assert.match(h.host.textContent ?? "", /No answer arrived for this step/u);
  const oldCheck = h.button("Check rows again");
  await h.render(false);
  assert.equal(oldCheck.isConnected, false);
  await h.render();

  const announcement = h.host.querySelector('[data-intake-problem] [role="alert"]');
  assert.match(announcement?.textContent ?? "", /May or may not be saved/u);
  assert.doesNotMatch(h.host.textContent ?? "", /Synthetic private delivery detail/u);
  assert.equal(h.button("Check rows again").disabled, true);
  await flush(() => h.button("Check rows again").click());
  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.filter(url => url.includes("/commands/")).length, 0);
  const check = h.button("Check what happened");
  assert.equal(check.disabled, false);
  await flush(() => check.click());

  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.filter(url => url.includes("/commands/")).length, 1);
  assert.equal(h.host.textContent?.includes("Check what happened"), false);
  assert.equal(h.button("Check rows again").disabled, false);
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
  await flush(() => h.button("Check rows again").click());
  await h.render(true, 1);
  assert.match(h.host.textContent ?? "", /Could not read the latest session/u);
  assert.match(h.host.textContent ?? "", /May or may not be saved/u);
  assert.doesNotMatch(h.host.textContent ?? "", /Synthetic private read detail/u);
  const check = h.button("Check what happened");
  assert.equal(check.disabled, false);
  const retry = h.button("Retry reading the session");
  retry.focus();
  await flush(() => retry.click());
  assert.equal(document.activeElement?.matches("[data-intake-status]"), true);
  assert.match(h.host.textContent ?? "", /Reading the latest session/u);
  assert.match(h.host.textContent ?? "", /May or may not be saved/u);
  assert.equal(check.isConnected && check.disabled, true);
  assert.equal(h.button("Check rows again").disabled, true);
  await flush(() => {
    check.click();
    h.button("Check rows again").click();
  });
  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.filter(url => url.includes("/commands/")).length, 0);
  await flush(() => finish(Response.json(before)));

  assert.equal(check.disabled, false);
  assert.equal(h.button("Check rows again").disabled, true);
  assert.equal(h.host.textContent?.includes("Could not read the latest session"), false);
  assert.equal(h.readUrls.length, 3);
  assert.ok(h.readUrls.every(url => url === h.readUrls[0]));
  await flush(() => check.click());
  assert.match(h.host.textContent ?? "", /May or may not be saved/u);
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
  await flush(() => h.button("Check rows again").click());
  assert.match(h.host.textContent ?? "", /Saved, but the session changed again/u);
  assert.equal(h.host.textContent?.includes("Check what happened"), false);
  assert.equal(h.button("Fix").disabled, true);
  assert.equal(h.button("Check rows again").disabled, true);
  await flush(() => h.button("Check rows again").click());
  assert.equal(h.calls.length, 1);
  await flush(() => h.button("Reload the session").click());
  assert.equal(h.calls.length, 1);
  assert.equal(h.readUrls.length, 3);
  assert.ok(h.readUrls.every(url => url === h.readUrls[0]));
  assert.equal(h.button("Check rows again").disabled, false);
  assert.equal(h.button("Fix").disabled, false);
});

it("reports when intake validation was never sent and offers no receipt check", async () => {
  const h = await mount(FIXTURE_INTAKE_VALIDATED, { unbound: true });
  await flush(() => h.button("Check rows again").click());
  assert.match(h.host.textContent ?? "", /This step was not sent/u);
  assert.equal(h.host.textContent?.includes("Check what happened"), false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.readUrls.length, 1);
  assert.equal(h.button("Check rows again").disabled, false);
});
