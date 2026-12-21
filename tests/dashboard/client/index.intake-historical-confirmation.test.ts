// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { IntakeCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import {
  historicalIntakeReceipt, historicalIntakeSessions, LATER_INTAKE_CORRECTION, UNCHANGED_INTAKE_CORRECTION,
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
    assert.equal(h.button(CHECK).disabled, false);
    assert.equal(h.button("Re-validate").disabled, true);
    assert.match(h.host.textContent ?? "", /It may or may not have been saved/u);
    assert.doesNotMatch(h.host.textContent ?? "", /Earlier update confirmed|Earlier step accepted/u);
    assert.doesNotMatch(h.host.textContent ?? "", /Reload the session/u);
  }
  if (accepted) assert.deepEqual(h.readUrls.slice(-2), [receiptUrl, sessionUrl]);

  let mapping = stage(h, "Mapping");
  await selectStage(mapping);
  const check = h.button(CHECK);
  check.focus();
  await flush(() => check.click());
  await flush(() => {
    h.button(CHECK).click();
    h.button("Re-validate").click();
  });
  let expectedFocus = mapping;
  if (accepted) {
    await h.render(false);
    await h.render();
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
  assert.ok(announcements[0]?.matches('[data-intake-status] [role="status"]'));
  assert.equal(h.host.textContent?.includes(CHECK), false);
  assert.equal(mapping.getAttribute("aria-selected"), "true");
  assert.equal(document.activeElement, expectedFocus);
  assert.equal(h.button("Re-validate").disabled, false);
  const start = [...h.host.querySelectorAll("button")].find(button => /^Start \d+ runs?$/u.test(button.textContent?.trim() ?? ""));
  assert.equal(start?.disabled, true);
  const review = stage(h, "Review");
  await selectStage(review);
  assert.equal(review.getAttribute("aria-selected"), "true");
  const panelId = review.getAttribute("aria-controls");
  assert.ok(panelId);
  const panel = document.getElementById(panelId);
  assert.ok(panel && h.host.contains(panel) && !panel.hidden);
  const corrections = panel.querySelector('section[aria-label="Corrected cells"]');
  assert.ok(corrections?.textContent?.includes(LATER_INTAKE_CORRECTION));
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
