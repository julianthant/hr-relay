// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { IntakeSessionWireSchema } from "../../../src/models/intake/wire.js";
import { IntakeCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import {
  historicalIntakeReceipt, historicalIntakeSessions, historicalValidationSessions, LATER_INTAKE_CORRECTION, UNCHANGED_INTAKE_CORRECTION,
} from "../../support/fixtures/dashboard/fixture-intake-historical-confirmation.js";
import { flush, mountIntakeWorkspace, unmountIntakeWorkspace } from "../../support/helpers/dashboard/intake-workspace.js";

afterEach(unmountIntakeWorkspace);

type Workspace = Awaited<ReturnType<typeof mountIntakeWorkspace>>;
const CHECK = "Check what happened";

function stage(h: Workspace, label: string): HTMLElement {
  const tab = [...h.host.querySelectorAll<HTMLElement>('[role="tab"]')].find(element => element.textContent?.startsWith(label));
  assert.ok(tab);
  return tab;
}

function selectStage(tab: HTMLElement) {
  return flush(() => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
}

function stagePanel(h: Workspace, tab: HTMLElement): HTMLElement {
  const panelId = tab.getAttribute("aria-controls");
  assert.ok(panelId);
  const panel = document.getElementById(panelId);
  assert.ok(panel && h.host.contains(panel) && !panel.hidden);
  return panel;
}

function statusRegion(h: Workspace): HTMLElement {
  const status = h.host.querySelector<HTMLElement>('[data-intake-status] > [role="status"]');
  assert.ok(status);
  return status;
}

async function sendOriginal(h: Workspace, accepted: boolean) {
  if (!accepted) return flush(() => h.button("Re-validate").click());
  await flush(() => h.button("Fix cell").click());
  const input = h.host.querySelector<HTMLInputElement>('input[name="intake-corrected-value"]');
  assert.ok(input);
  await flush(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, UNCHANGED_INTAKE_CORRECTION);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(() => h.button("Save and recheck").click());
}

function verifyOriginalRequest(request: unknown, accepted: boolean) {
  const original = IntakeCommandRequestSchema.parse(request);
  assert.equal(original.type, accepted ? "correct-intake-row" : "validate-intake");
  if (original.type === "correct-intake-row") {
    assert.equal(original.payload.sourceRow, 3);
    assert.equal(original.payload.correctedValue, UNCHANGED_INTAKE_CORRECTION);
  }
  return original;
}

function assertUnverifiedCheck(h: Workspace) {
  assert.equal(h.button(CHECK).disabled, false);
  assert.equal(h.button("Re-validate").disabled, true);
  assert.match(h.host.textContent ?? "", /It may or may not have been saved/u);
  assert.doesNotMatch(h.host.textContent ?? "", /Earlier update confirmed|Earlier step accepted/u);
  assert.doesNotMatch(h.host.textContent ?? "", /Reload the session/u);
}

it.each([
  { accepted: false, title: "Earlier update confirmed" },
  { accepted: true, title: "Earlier step accepted without a change" },
])("shows $title and keeps the latest stage and correction after exact Check", async ({ accepted, title }) => {
  const { before, latest } = historicalIntakeSessions(accepted);
  let sent: ReturnType<typeof IntakeCommandRequestSchema.parse> | undefined;
  const checked: string[] = [];
  let current = before;
  let releaseReceipt: ((response: Response) => void) | undefined;
  const h = await mountIntakeWorkspace(before, {
    post: async request => {
      sent = IntakeCommandRequestSchema.parse(request);
      throw new Error("Synthetic lost reply");
    },
    read: async (_count, url) => {
      if (!url.includes("/commands/")) return Response.json(current);
      checked.push(url);
      assert.ok(sent);
      if (checked.length === 1) return Response.json({ state: "unavailable" });
      if (checked.length === 2) return Response.json(historicalIntakeReceipt({ ...sent, source: "cli" }, accepted));
      if (accepted && checked.length === 3) {
        return Response.json({ ...historicalIntakeReceipt(sent, accepted), noOpVersion: undefined });
      }
      return new Promise(resolve => { releaseReceipt = resolve; });
    },
  });
  await sendOriginal(h, accepted);
  const original = verifyOriginalRequest(h.calls[0], accepted);
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  const receiptUrl = `${sessionUrl}/commands/${original.commandId}`;
  const failedChecks = accepted ? 3 : 2;
  for (let open = 0; open < failedChecks; open++) {
    await h.render(false);
    await h.render();
    if (open === 2) current = latest;
    assert.equal(h.button("Re-validate").disabled, true);
    await flush(() => h.button(CHECK).click());
    assertUnverifiedCheck(h);
  }
  if (accepted) assert.deepEqual(h.readUrls.slice(-2), [receiptUrl, sessionUrl]);

  let mapping = stage(h, "Mapping");
  await selectStage(mapping);
  let liveRegion = statusRegion(h);
  const check = h.button(CHECK);
  check.focus();
  await flush(() => check.click());
  assert.equal(statusRegion(h) === liveRegion, true);
  assert.equal(liveRegion.textContent, "Waiting for Relay to answer…");
  await flush(() => {
    h.button(CHECK).click();
    h.button("Re-validate").click();
  });
  let expectedFocus = mapping;
  if (accepted) {
    await h.render(false);
    await h.render();
    liveRegion = statusRegion(h);
    assert.equal(liveRegion.textContent, "Waiting for Relay to answer…");
    assert.equal(h.button(CHECK).disabled, true);
    assert.equal(h.button("Re-validate").disabled, true);
    mapping = stage(h, "Mapping");
    await selectStage(mapping);
    const close = h.host.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    assert.ok(close);
    close.focus();
    expectedFocus = close;
  }
  assert.equal(checked.length, failedChecks + 1);
  assert.ok(releaseReceipt);
  const release = releaseReceipt;
  current = latest;
  await flush(() => release(Response.json(historicalIntakeReceipt(original, accepted))));

  const announcements = [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]:not([aria-live="off"])')]
    .filter(element => element.textContent?.includes(title));
  assert.equal(announcements.length, 1);
  assert.equal(announcements[0] === liveRegion, true);
  assert.equal(statusRegion(h) === liveRegion, true);
  assert.equal(h.host.textContent?.includes(CHECK), false);
  assert.equal(mapping.getAttribute("aria-selected"), "true");
  assert.equal(document.activeElement === expectedFocus, true);
  assert.equal(h.button("Re-validate").disabled, false);
  const start = [...h.host.querySelectorAll("button")].find(button => /^Start \d+ runs?$/u.test(button.textContent?.trim() ?? ""));
  assert.equal(start?.disabled, true);
  const review = stage(h, "Review");
  await selectStage(review);
  assert.equal(review.getAttribute("aria-selected"), "true");
  assert.equal(statusRegion(h) === liveRegion, true);
  assert.ok(liveRegion.textContent?.includes(title));
  const panelId = review.getAttribute("aria-controls");
  assert.ok(panelId);
  const panel = document.getElementById(panelId);
  assert.ok(panel && h.host.contains(panel) && !panel.hidden);
  const corrections = panel.querySelector('section[aria-label="Corrected cells"]');
  assert.ok(corrections);
  assert.ok(corrections.textContent?.includes(LATER_INTAKE_CORRECTION));
  const employeeId = latest.targets.find(target => target.targetFieldId === "emplId");
  assert.ok(employeeId);
  const correctionRows = Array.from(corrections.querySelectorAll("span"), row => row.textContent);
  assert.ok(correctionRows.includes(`row 2 · ${employeeId.label} → “${LATER_INTAKE_CORRECTION}”`));
  if (accepted) assert.ok(correctionRows.includes(`row 3 · ${employeeId.label} → “${UNCHANGED_INTAKE_CORRECTION}”`));
  assert.equal(h.button("Fix cell").disabled, false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.enqueued, 0);
  assert.deepEqual(checked, Array.from({ length: failedChecks + 1 }, () => receiptUrl));
});

async function startHistoricalCheck(dayRequest: number) {
  const { before, latest } = historicalIntakeSessions(false);
  let current: typeof latest | Promise<typeof latest> = before;
  let finish: ((response: Response) => void) | undefined;
  const h = await mountIntakeWorkspace(before, {
    nowIso: "2026-08-03T17:00:00.000Z",
    post: async () => { throw new Error("Synthetic lost reply"); },
    read: async (_count, url) => url.includes("/commands/")
      ? new Promise(resolve => { finish = resolve; }) : Response.json(await current),
  });
  await sendOriginal(h, false);
  const original = verifyOriginalRequest(h.calls[0], false);
  if (dayRequest !== 0) await h.render(true, dayRequest);
  await flush(() => h.button(CHECK).click());
  const release = finish;
  assert.ok(release);
  return {
    h, latest,
    serve: (session: typeof latest | Promise<typeof latest>) => { current = session; },
    settle: () => flush(() => release(Response.json(historicalIntakeReceipt(original, false)))),
    receiptUrl: `http://intake.test/api/v1/intake/${before.intakeSessionId}/commands/${original.commandId}`,
  };
}

it.each([
  { timing: "after", dayRequest: 0 },
  { timing: "before", dayRequest: 1 },
  { timing: "after", dayRequest: 1 },
] as const)("announces Check once when Intake reopens $timing settlement on day request $dayRequest", async ({ timing, dayRequest }) => {
  const { h, latest, serve, settle, receiptUrl } = await startHistoricalCheck(dayRequest);
  const newestValue = "10-5678";
  const newest = IntakeSessionWireSchema.parse({ ...latest, expectedVersion: latest.expectedVersion + 1,
    corrections: latest.corrections.map(row => ({ ...row, correctedValue: newestValue })) });
  await h.render(false, dayRequest);
  if (timing === "before") {
    await h.render(true, dayRequest);
    assert.equal(h.button(CHECK).disabled, true);
    assert.equal(h.button("Re-validate").disabled, true);
  }
  serve(timing === "after" ? latest : newest);
  await settle();
  if (timing === "after") {
    assert.equal(h.host.textContent, "");
    let finishRead!: (session: typeof latest) => void;
    serve(new Promise<typeof latest>(resolve => { finishRead = resolve; }));
    await h.render(true, dayRequest);
    assert.doesNotMatch(h.host.textContent ?? "", /Earlier update confirmed/u);
    await h.render(false, dayRequest);
    await flush(() => finishRead(latest));
    serve(newest);
    await h.render(true, dayRequest);
  }
  assert.match(statusRegion(h).textContent ?? "", /Earlier update confirmed/u);
  assert.equal(h.host.textContent?.includes(CHECK), false);
  assert.equal(h.button("Re-validate").disabled, false);
  const review = stage(h, "Review");
  await selectStage(review);
  assert.ok(stagePanel(h, review).textContent?.includes(newestValue));
  await h.render(false, dayRequest);
  await h.render(true, dayRequest);
  assert.doesNotMatch(h.host.textContent ?? "", /Earlier update confirmed/u);
  assert.equal(h.host.textContent?.includes(CHECK), false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.enqueued, 0);
  assert.deepEqual(h.readUrls.filter(url => url.includes("/commands/")), [receiptUrl]);
});

it.each([
  { change: "day request", dayRequest: 1, binding: undefined },
  { change: "actor", dayRequest: 0, binding: { actorId: "other-operator", nowIso: "2026-08-03T17:00:00.000Z" } },
  { change: "authority", dayRequest: 0, binding: { actorId: "local-operator", nowIso: "2026-08-03T17:11:00.000Z" } },
])("keeps an unseen Check confirmation out of a replacement $change", async ({ dayRequest, binding }) => {
  const { h, latest, serve, settle, receiptUrl } = await startHistoricalCheck(0);
  await h.render(false);
  serve(latest);
  await settle();
  await h.render(true, dayRequest, binding);
  assert.doesNotMatch(h.host.textContent ?? "", /Earlier update confirmed/u);
  assert.equal(h.host.textContent?.includes(CHECK), false);
  assert.equal(h.button("Re-validate").disabled, false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.enqueued, 0);
  assert.deepEqual(h.readUrls.filter(url => url.includes("/commands/")), [receiptUrl]);
});

it.each([
  { stageLabel: "Mapping", validationCleared: true },
  { stageLabel: "Review", validationCleared: false },
] as const)("announces Check and focuses $stageLabel after an automatic Review and a later correction", async ({ stageLabel, validationCleared }) => {
  const { initial, validated, corrected } = historicalValidationSessions();
  const latest = validationCleared ? corrected : historicalIntakeSessions(false).latest;
  const receipt = Promise.withResolvers<Response>();
  let current = initial;
  let lost: ReturnType<typeof IntakeCommandRequestSchema.parse> | undefined;
  const h = await mountIntakeWorkspace(initial, {
    post: async (request, count) => {
      const sent = verifyOriginalRequest(request, false);
      if (count === 1) {
        assert.equal(sent.target.expectedVersion, initial.expectedVersion);
        current = validated;
        return Response.json(historicalIntakeReceipt(sent, false).result);
      }
      assert.equal(count, 2);
      assert.equal(sent.target.expectedVersion, validated.expectedVersion);
      lost = sent;
      throw new Error("Synthetic lost reply");
    },
    read: async (_count, url) => {
      if (!url.includes("/commands/")) return Response.json(current);
      assert.ok(lost);
      assert.ok(url.endsWith(`/commands/${lost.commandId}`));
      return receipt.promise;
    },
  });
  const mapping = stage(h, "Mapping");
  const review = stage(h, "Review");
  assert.equal(mapping.getAttribute("aria-selected"), "true");
  await flush(() => h.button("Validate").click());
  assert.equal(review.getAttribute("aria-selected"), "true");
  await flush(() => h.button("Re-validate").click());
  assert.equal(h.button("Re-validate").disabled, true);
  assert.equal(review.getAttribute("aria-selected"), "true");
  assert.equal(stagePanel(h, review).querySelector('section[aria-label="Corrected cells"]') === null, true);
  current = latest;
  const liveRegion = statusRegion(h);
  const check = h.button(CHECK);
  await flush(() => {
    check.focus();
    check.click();
  });
  assert.equal(statusRegion(h) === liveRegion, true);
  assert.equal(liveRegion.textContent, "Waiting for Relay to answer…");
  assert.equal(document.activeElement === liveRegion.parentElement, true);
  assert.ok(lost);
  const request = lost;
  await flush(() => receipt.resolve(Response.json(historicalIntakeReceipt(request, false))));

  const selected = stageLabel === "Mapping" ? mapping : review;
  assert.equal(selected.getAttribute("aria-selected"), "true");
  assert.equal(document.activeElement === selected, true);
  assert.equal(statusRegion(h) === liveRegion, true);
  assert.match(liveRegion.textContent ?? "", /Earlier update confirmed/u);
  assert.equal(liveRegion.textContent?.includes(LATER_INTAKE_CORRECTION), false);
  assert.equal(h.host.textContent?.includes(CHECK), false);
  assert.equal(h.button(validationCleared ? "Validate" : "Re-validate").disabled, false);
  const start = validationCleared ? h.button("Start runs") : [...h.host.querySelectorAll("button")]
    .find(button => /^Start \d+ runs?$/u.test(button.textContent?.trim() ?? ""));
  assert.equal(start?.disabled, true);
  const employeeId = latest.targets.find(target => target.targetFieldId === "emplId");
  assert.ok(employeeId);
  const expectedRow = `row 2 · ${employeeId.label} → “${LATER_INTAKE_CORRECTION}”`;
  if (validationCleared) {
    assertCorrectionHistory(stagePanel(h, selected), expectedRow);
    await selectStage(review);
  }
  assert.equal(review.getAttribute("aria-selected"), "true");
  const panel = stagePanel(h, review);
  if (validationCleared) assert.match(panel.textContent ?? "", /Rows not checked yet/u);
  else assert.doesNotMatch(panel.textContent ?? "", /Rows not checked yet/u);
  assertCorrectionHistory(panel, expectedRow);
  assert.equal(statusRegion(h) === liveRegion, true);
  assert.match(liveRegion.textContent ?? "", /Earlier update confirmed/u);
  assert.equal(h.calls.length, 2);
  assert.equal(h.enqueued, 0);
  const sessionUrl = `http://intake.test/api/v1/intake/${initial.intakeSessionId}`;
  assert.deepEqual(h.readUrls, [sessionUrl, sessionUrl, `${sessionUrl}/commands/${request.commandId}`, sessionUrl]);
});

function assertCorrectionHistory(panel: HTMLElement, expectedRow: string) {
  const corrections = panel.querySelector('section[aria-label="Corrected cells"]');
  assert.ok(corrections);
  const rows = Array.from(corrections.querySelectorAll("span"), row => row.textContent)
    .filter(text => text?.startsWith("row "));
  assert.deepEqual(rows, [expectedRow]);
}

it.each([
  { accepted: false, title: "Earlier update confirmed" },
  { accepted: true, title: "Earlier step accepted without a change" },
])("waits for a compatible reopened session before announcing $title", async ({ accepted, title }) => {
  const { before, latest } = historicalIntakeSessions(accepted);
  const receipt = Promise.withResolvers<Response>();
  const reopened = Promise.withResolvers<Response>();
  const h = await mountIntakeWorkspace(before, {
    post: async () => { throw new Error("Synthetic lost reply"); },
    read: async (count, url) => {
      if (url.includes("/commands/")) return receipt.promise;
      if (count === 1) return Response.json(before);
      if (count === 3) return reopened.promise;
      if (count === 5) return Response.json({ ...latest, corrections: before.corrections });
      assert.ok(count === 4 || count === 6);
      return Response.json(latest);
    },
  });
  await sendOriginal(h, accepted);
  const original = verifyOriginalRequest(h.calls[0], accepted);
  await flush(() => h.button(CHECK).click());
  await h.render(false);
  await h.render();
  assert.equal(h.button(CHECK).disabled, true);
  await flush(() => receipt.resolve(Response.json(historicalIntakeReceipt(original, accepted))));
  assert.doesNotMatch(statusRegion(h).textContent ?? "", /Earlier update confirmed|Earlier step accepted/u);
  assert.equal(h.button("Re-validate").disabled, true);
  await flush(() => reopened.resolve(Response.json(before)));
  assert.doesNotMatch(statusRegion(h).textContent ?? "", /Earlier update confirmed|Earlier step accepted/u);
  assert.equal(h.button("Re-validate").disabled, true);
  await flush(() => h.button("Retry reading the session").click());
  assert.doesNotMatch(statusRegion(h).textContent ?? "", /Earlier update confirmed|Earlier step accepted/u);
  assert.equal(h.button("Re-validate").disabled, true);
  await flush(() => h.button("Re-validate").click());
  await flush(() => h.button("Retry reading the session").click());
  assert.ok(statusRegion(h).textContent?.includes(title));
  assert.equal(h.button("Re-validate").disabled, false);
  assert.equal(h.host.textContent?.includes(CHECK), false);
  const review = stage(h, "Review");
  await selectStage(review);
  assert.ok(stagePanel(h, review).textContent?.includes(LATER_INTAKE_CORRECTION));
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  assert.deepEqual(h.readUrls, [sessionUrl, `${sessionUrl}/commands/${original.commandId}`, sessionUrl, sessionUrl, sessionUrl, sessionUrl]);
  assert.equal(h.calls.length, 1);
  assert.equal(h.enqueued, 0);
});
