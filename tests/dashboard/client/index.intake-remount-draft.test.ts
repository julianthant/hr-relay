// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { formatTime } from "../../../src/dashboard/lib/date-format.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../src/models/intake/wire.js";
import { IntakeCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { FIXTURE_INTAKE_MANIFEST, FIXTURE_INTAKE_VALIDATED } from "../../support/fixtures/dashboard/fixture-intake.js";
import { flush, mountIntakeWorkspace, unmountIntakeWorkspace } from "../../support/helpers/dashboard/intake-workspace.js";

afterEach(unmountIntakeWorkspace);

function assertReadLocked(findButton: (text: string) => HTMLButtonElement | undefined): void {
  assert.equal(findButton("Re-validate")?.disabled ?? true, true);
  assert.equal(findButton("Save and recheck")?.disabled ?? true, true);
}

it.each([false, true])("keeps confirmed validation and a new draft when the reopened workspace read fails after settlement (new day: %s)", async newDay => {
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
  assert.ok(loading() === null);
  assert.ok(!h.host.textContent?.includes(`validated ${formatTime(validatedAt)}`));

  if (newDay) await h.render(true, 1);
  else await flush(() => h.button("Retry reading the session").click());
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

it("keeps the retained session and tab focus while retrying a failed reopen read", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  const retry = Promise.withResolvers<Response>();
  const h = await mountIntakeWorkspace(before, {
    read: async count => {
      if (count === 2) throw new Error("Synthetic reopen read failure");
      return count === 3 ? retry.promise : Response.json(before);
    },
  });
  await h.render(false);
  await h.render();
  const tab = h.host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
  assert.ok(tab);
  tab.focus();
  await flush(() => h.button("Retry reading the session").click());
  assert.equal(document.activeElement === tab, true);
  assert.equal(h.button("Fix cell").disabled, true);
  assert.equal(h.button("Re-validate").disabled, true);
  await flush(() => retry.resolve(Response.json(before)));
  assert.equal(document.activeElement === tab, true);
  assert.equal(h.button("Re-validate").disabled, false);
  assert.equal(h.readUrls.length, 3);
  assert.equal(h.calls.length, 0);
});

async function openComparison(host: HTMLElement): Promise<HTMLInputElement> {
  const tab = [...host.querySelectorAll('[role="tab"]')].find(node => node.textContent === "Rerun diff");
  assert.ok(tab instanceof HTMLButtonElement);
  await flush(() => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
  assert.equal(tab.getAttribute("aria-selected"), "true");
  const label = [...host.querySelectorAll("label")].find(node => node.textContent === "Earlier import manifest");
  const input = label?.control;
  assert.ok(input instanceof HTMLInputElement);
  return input;
}

function setComparisonDraft(input: HTMLInputElement, manifestId: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, manifestId);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("keeps editing and preparation locked below a recovered conflict version after reopening Intake", async () => {
  const current = FIXTURE_INTAKE_VALIDATED;
  const before = IntakeSessionWireSchema.parse({ ...current, expectedVersion: 2 });
  const comparisonManifestId = FIXTURE_INTAKE_MANIFEST.intakeManifestId;
  assert.ok(comparisonManifestId);
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  let served = before;
  let request: ReturnType<typeof IntakeCommandRequestSchema.parse> | undefined;
  const h = await mountIntakeWorkspace(before, {
    post: async body => {
      request = IntakeCommandRequestSchema.parse(body);
      throw new Error("Synthetic lost comparison reply");
    },
    read: async (_count, url) => {
      if (url === sessionUrl) return Response.json(served);
      assert.ok(request);
      assert.equal(url, `${sessionUrl}/commands/${request.commandId}`);
      return Response.json({ state: "recorded", request, appliedVersion: null,
        result: { state: "conflict", commandId: request.commandId, currentVersion: 3, message: "Synthetic comparison conflict." } });
    },
  });
  const draft = await openComparison(h.host);
  await flush(() => setComparisonDraft(draft, comparisonManifestId));
  await flush(() => h.button("Compare import").click());
  const sent = IntakeCommandRequestSchema.parse(h.calls[0]);
  assert.ok(sent.type === "inspect-intake");
  assert.deepEqual(sent.target, { intakeSessionId: before.intakeSessionId, expectedVersion: 2 });
  assert.deepEqual(sent.payload, { comparisonManifestId });
  await flush(() => h.button("Check what happened").click());
  assert.equal(draft.disabled, true);
  served = current;
  await flush(() => h.button("Reload the session").click());
  assert.equal(draft.disabled, false);
  assert.equal(h.button("Compare import").disabled, false);

  served = before;
  await h.render(false);
  await h.render();
  assert.equal(draft.isConnected, false);
  assert.match(h.host.textContent ?? "", /Could not read the latest session/u);
  assert.ok(h.host.querySelector('[role="tablist"]'));
  assert.equal(h.button("Re-validate").disabled, true);
  assert.equal(h.button("Fix cell").disabled, true);
  assert.ok(!h.host.textContent?.includes("Check what happened"));

  served = current;
  await flush(() => h.button("Retry reading the session").click());
  assert.equal(h.button("Fix cell").disabled, false);
  const reopenedDraft = await openComparison(h.host);
  assert.equal(reopenedDraft.value, "");
  await flush(() => setComparisonDraft(reopenedDraft, comparisonManifestId));
  assert.equal(h.button("Compare import").disabled, false);

  served = before;
  await h.render(true, 1);
  assert.equal(reopenedDraft.disabled, true);
  for (const label of ["Compare import", "Re-validate"]) {
    const button = h.button(label);
    assert.equal(button.disabled, true);
    await flush(() => button.click());
  }
  assert.deepEqual(h.readUrls, [sessionUrl, `${sessionUrl}/commands/${sent.commandId}`, ...Array<string>(4).fill(sessionUrl)]);
  assert.equal(h.calls.length, 1);
});

it.each([false, true])("keeps saved validation and matching overlays across reopens (settled closed: %s)", async settleClosed => {
  const before = FIXTURE_INTAKE_VALIDATED;
  assert.equal(before.validation.state, "validated");
  const validatedAt = "2026-08-03T17:10:00.000Z";
  const saved = IntakeSessionWireSchema.parse({ ...before, expectedVersion: before.expectedVersion + 1,
    updatedAt: validatedAt, validation: { ...before.validation, validatedAt, readAt: validatedAt } });
  const overlay = { ...saved, rowCount: saved.rowCount + 1 };
  const dispatch = Promise.withResolvers<void>();
  let served = before;
  const h = await mountIntakeWorkspace(before, {
    post: async body => {
      const { commandId } = IntakeCommandRequestSchema.parse(body);
      await dispatch.promise;
      served = saved;
      return Response.json({ state: "applied", commandId,
        affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }] });
    },
    read: async () => Response.json(served),
  });
  await flush(() => h.button("Re-validate").click());
  if (settleClosed) await h.render(false);
  await flush(() => dispatch.resolve());
  const versionTime = formatTime(validatedAt);
  if (!settleClosed) assert.ok(h.host.textContent?.includes(`validated ${versionTime}`));
  for (const kept of [saved, overlay]) {
    served = before;
    await h.render(false);
    await h.render();
    assert.match(h.host.textContent ?? "", /Could not read the latest session/u);
    assert.ok(h.host.textContent?.includes(`${kept.rowCount} rows read`));
    assert.ok(h.host.textContent?.includes(`validated ${versionTime}`));
    const validate = h.button("Re-validate");
    assert.equal(validate.disabled, true);
    await flush(() => validate.click());
    served = overlay;
    await flush(() => h.button("Retry reading the session").click());
    assert.equal(h.button("Re-validate").disabled, false);
    assert.ok(h.host.textContent?.includes(`${overlay.rowCount} rows read`));
  }
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.readUrls, Array<string>(6).fill(`http://intake.test/api/v1/intake/${before.intakeSessionId}`));
});

it.each(["actor", "epoch"] as const)("drops the exact session when the %s changes during a read", async changed => {
  const before = FIXTURE_INTAKE_VALIDATED;
  const replacement = Promise.withResolvers<Response>();
  const nowIso = "2026-08-03T17:00:00.000Z";
  const h = await mountIntakeWorkspace(before, {
    nowIso,
    read: async count => count === 1 ? Response.json(before) : replacement.promise,
  });
  const original = h.button("Re-validate");
  assert.equal(original.disabled, false);
  await h.render(true, 0, {
    actorId: changed === "actor" ? "other-operator" : "local-operator",
    nowIso: changed === "epoch" ? "2026-08-03T17:01:00.000Z" : nowIso,
  });
  assert.ok(h.host.querySelector('[role="tablist"]') === null);
  assert.equal(original.isConnected, false);
  await flush(() => replacement.reject(new Error("Synthetic replacement read failure")));
  assert.match(h.host.textContent ?? "", /Could not read the latest session/u);
  assert.ok(h.host.querySelector('[role="tablist"]') === null);
  assert.equal(h.calls.length, 0);
});

async function reopenAfterLostValidation(latest: IntakeSessionWire, appliedVersion: number, checkSnapshot = latest, reopenFails = false) {
  const before = FIXTURE_INTAKE_VALIDATED;
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  const receipt = Promise.withResolvers<Response>();
  const h = await mountIntakeWorkspace(before, {
    post: async () => { throw new Error("Synthetic lost validation reply"); },
    read: async (count, url) => {
      if (url !== sessionUrl) return receipt.promise;
      if (count === 2 && reopenFails) throw new Error("Synthetic reopen read failure");
      return Response.json(count === 1 ? before : count === 4 ? checkSnapshot : latest);
    },
  });
  await flush(() => h.button("Re-validate").click());
  const request = IntakeCommandRequestSchema.parse(h.calls[0]);
  assert.equal(request.type, "validate-intake");
  assert.equal(request.target.expectedVersion, before.expectedVersion);
  await h.render(false);
  await h.render();
  const receiptUrl = `${sessionUrl}/commands/${request.commandId}`;
  const finishCheck = () => flush(() => receipt.resolve(Response.json({
    state: "recorded", request, appliedVersion,
    result: { state: "applied", commandId: request.commandId, affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }] },
  })));
  return { ...h, sessionUrl, receiptUrl, finishCheck };
}

it("keeps Mapping and its focus when Check confirms validation before a newer correction", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  const correctedAt = "2026-08-03T17:11:00.000Z";
  const latest = IntakeSessionWireSchema.parse({ ...before, state: "mapping", validation: { state: "none" },
    expectedVersion: before.expectedVersion + 2, updatedAt: correctedAt,
    corrections: [{ sourceRow: 2, field: "emplId", correctedValue: "10456712", correctedAt }] });
  const h = await reopenAfterLostValidation(latest, before.expectedVersion + 1);
  const mapping = h.host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
  assert.ok(mapping);
  assert.match(mapping.textContent ?? "", /^Mapping/u);
  mapping.focus();
  const check = h.button("Check what happened");
  assert.equal(check.disabled, false);
  await flush(() => check.click());
  const validate = h.button("Validate");
  assert.equal(validate.disabled, true);
  await flush(() => validate.click());
  assert.ok(document.activeElement === mapping);
  await h.finishCheck();
  assert.equal(mapping.getAttribute("aria-selected"), "true");
  assert.ok(document.activeElement === mapping);
  assert.equal(h.button("Validate").disabled, false);
  assert.doesNotMatch(h.host.textContent ?? "", /Check what happened|Re-validate/u);
  assert.deepEqual(h.readUrls, [h.sessionUrl, h.sessionUrl, h.receiptUrl, h.sessionUrl]);
  assert.equal(h.calls.length, 1);
});

it.each([false, true])("opens Review when an advanced validation receipt settles at the displayed revision (failed reopen: %s)", async failed => {
  const before = FIXTURE_INTAKE_VALIDATED;
  assert.ok(before.validation.state === "validated");
  const validatedAt = "2026-08-03T17:11:00.000Z";
  const latest = IntakeSessionWireSchema.parse({ ...before, expectedVersion: before.expectedVersion + 2,
    updatedAt: validatedAt, validation: { ...before.validation, validatedAt, readAt: validatedAt } });
  const h = await reopenAfterLostValidation(latest, latest.expectedVersion, latest, failed);
  const mapping = h.host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="false"]');
  assert.match(mapping?.textContent ?? "", /^Mapping/u);
  await flush(() => mapping?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
  assert.equal(mapping?.getAttribute("aria-selected"), "true");
  await flush(() => h.button("Check what happened").click());
  await h.finishCheck();
  if (failed) {
    assert.equal(mapping?.getAttribute("aria-selected"), "true");
    assert.equal(h.button("Re-validate").disabled, true);
    await flush(() => h.button("Retry reading the session").click());
  }
  assert.equal(mapping?.getAttribute("aria-selected"), "false");
  assert.match(h.host.querySelector('[role="tab"][aria-selected="true"]')?.textContent ?? "", /^Review/u);
  assert.ok(h.host.textContent?.includes(`validated ${formatTime(validatedAt)}`));
  assert.doesNotMatch(h.host.textContent ?? "", /Check what happened/u);
  assert.deepEqual(h.readUrls, [h.sessionUrl, h.sessionUrl, h.receiptUrl, ...Array<string>(failed ? 2 : 1).fill(h.sessionUrl)]);
  assert.equal(h.calls.length, 1);
});

it("returns focus to Mapping when Check reads an older validation snapshot after a correction", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  assert.ok(before.validation.state === "validated");
  const validatedAt = "2026-08-03T17:10:00.000Z";
  const saved = IntakeSessionWireSchema.parse({ ...before, expectedVersion: before.expectedVersion + 1,
    updatedAt: validatedAt, validation: { ...before.validation, validatedAt, readAt: validatedAt } });
  const correctedAt = "2026-08-03T17:11:00.000Z";
  const latest = IntakeSessionWireSchema.parse({ ...saved, state: "mapping", validation: { state: "none" },
    expectedVersion: saved.expectedVersion + 1, updatedAt: correctedAt,
    corrections: [{ sourceRow: 3, field: "emplId", correctedValue: "10456712", correctedAt }] });
  const h = await reopenAfterLostValidation(latest, saved.expectedVersion, saved);
  const mapping = h.host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
  assert.ok(mapping);
  assert.match(mapping.textContent ?? "", /^Mapping/u);
  const sourceState = () => h.host.querySelector('section[aria-label="Source file"] [data-slot="badge"]')?.textContent;
  assert.equal(sourceState(), "mapping");
  assert.equal(h.button("Validate").disabled, true);
  const check = h.button("Check what happened");
  assert.equal(check.disabled, false);
  await flush(() => check.focus());
  assert.ok(document.activeElement === check);
  await flush(() => check.click());
  assert.deepEqual(h.readUrls, [h.sessionUrl, h.sessionUrl, h.receiptUrl]);
  await h.finishCheck();
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.readUrls, [h.sessionUrl, h.sessionUrl, h.receiptUrl, h.sessionUrl]);
  assert.equal(sourceState(), "mapping");
  assert.equal(h.button("Validate").disabled, false);
  assert.doesNotMatch(h.host.textContent ?? "", /Check what happened|Re-validate/u);
  assert.match(h.host.querySelector('[data-intake-status] > [role="status"]')?.textContent ?? "", /Earlier update confirmed/u);
  assert.equal(mapping.getAttribute("aria-selected"), "true");
  assert.ok(h.host.querySelector('[role="tab"][aria-selected="true"]') === mapping);
  assert.ok(document.activeElement === mapping);

  const source = h.host.querySelector('section[aria-label="Source file"]');
  assert.ok(source);
  const header = [...source.querySelectorAll("label")].find(label => label.textContent === "Header row")?.control;
  assert.ok(header instanceof HTMLButtonElement);
  assert.equal(header.getAttribute("role"), "combobox");
  assert.equal(header.getAttribute("data-value"), String(latest.headerRowIndex));
  assert.equal(header.disabled, false);
  await flush(() => {
    header.focus();
    header.click();
  });
  assert.equal(header.getAttribute("aria-expanded"), "true");
  const alternative = document.querySelector<HTMLElement>('[role="option"][data-value="0"]');
  assert.ok(alternative);
  assert.match(alternative.textContent ?? "", /^row 1 — Onboarding roster/u);
  await flush(() => alternative.click());
  assert.match(source.textContent ?? "", /Changing the layout discards the decisions made under the old one/u);
  assert.match(source.textContent ?? "", /1 correction and 0 exclusions/u);
  assert.equal(header.getAttribute("data-value"), String(latest.headerRowIndex));
  assert.equal(h.calls.length, 1);
});
