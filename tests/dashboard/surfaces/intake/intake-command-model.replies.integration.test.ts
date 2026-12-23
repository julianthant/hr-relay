// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, describe, it } from "vitest";
import type { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { IntakeWorkspace } from "../../../../src/dashboard/surfaces/intake/intake.js";
import type { useIntakeCommands, IntakeRequest } from "../../../../src/dashboard/surfaces/intake/intake-command-model.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import { FIXTURE_INTAKE_MAPPING } from "../../../support/fixtures/dashboard/fixture-intake.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { ACTOR, COMMAND_ID, UnsubscribedDay, applied, clientFor, mount, renderRoot, unmountRoot, validated } from "../../../support/helpers/dashboard/intake-command-harness.js";

afterEach(unmountRoot);

type Reply = (sent: IntakeRequest) => unknown;
const refusal: Reply = sent => ({ state: "rejected", commandId: sent.commandId, code: "invalid-state", message: "Synthetic refusal." });
const TYPED_REPLIES: readonly (readonly [string, string, Reply, { recoverable: boolean; readback?: IntakeSessionWire }])[] = [
  ["a server refusal", "rejected", refusal, { recoverable: false }],
  ["a confirmation request", "confirmation-required", sent => ({
    state: "confirmation-required", commandId: sent.commandId, warningDigest: "a".repeat(64), message: "Synthetic confirmation." }), { recoverable: false }],
  ["a server conflict", "conflict", sent => ({
    state: "conflict", commandId: sent.commandId, currentVersion: sent.target.expectedVersion + 3, message: "Synthetic conflict." }), { recoverable: false }],
  ["a lost reply", "lost-reply", () => { throw new Error("synthetic lost reply"); }, { recoverable: true }],
  ["a reply for another command", "unverified", sent => applied({ ...sent, commandId: COMMAND_ID }), { recoverable: true }],
  ["an applied reply the session does not show", "unverified", sent => applied(sent), { recoverable: true }],
  ["an applied reply superseded by a newer version", "conflict", sent => applied(sent), { recoverable: false,
    readback: IntakeSessionWireSchema.parse({ ...validated(), expectedVersion: FIXTURE_INTAKE_MAPPING.expectedVersion + 2 }) }],
];

describe("Intake keeps each typed reply distinct", () => {
  it.each(TYPED_REPLIES)("reports %s as %s and checks only unknown results", async (_label, kind, reply, { recoverable, readback }) => {
    const sent: IntakeRequest[] = [];
    const client = clientFor(() => readback ?? FIXTURE_INTAKE_MAPPING, command => {
      sent.push(command);
      return reply(command);
    });
    let model!: ReturnType<typeof useIntakeCommands>;
    const adopted: IntakeSessionWire[] = [];
    await mount(client, value => { model = value; }, value => { adopted.push(value); });
    await act(async () => { model.issue(FIXTURE_INTAKE_MAPPING, { type: "validate-intake" }, "validate"); });
    assert.equal(model.problem?.kind, kind);
    assert.equal(model.recovery !== null, recoverable);
    assert.equal(model.busy, recoverable);
    assert.equal(sent.length, 1);
    assert.equal(adopted.length, 0);
    const problem = model.problem;
    if (problem?.kind === "rejected") assert.deepEqual([problem.code, problem.detail], ["invalid-state", "Synthetic refusal."]);
    if (problem?.kind === "confirmation-required") assert.equal(problem.detail, "Synthetic confirmation.");
    if (problem?.kind === "conflict") assert.deepEqual([problem.applied, problem.currentVersion],
      readback === undefined ? [false, FIXTURE_INTAKE_MAPPING.expectedVersion + 3] : [true, undefined]);
  });
});

async function mountWorkspace(client: ReturnType<typeof createDashboardClient>): Promise<HTMLElement> {
  const workspace = createElement(IntakeWorkspace, {
    workflowLabel: "Fixture workflow", actorId: ACTOR, supportsDryRun: true,
    sessionId: FIXTURE_INTAKE_MAPPING.intakeSessionId, onClose: () => undefined, onEnqueued: () => undefined,
  });
  const bound = createElement(FixtureCommandBinding, { actorId: ACTOR, children: createElement(UnsubscribedDay, { children: workspace }) });
  await renderRoot(createElement(DashboardClientProvider, { client, children: bound }));
  return document.body;
}
function buttonIn(scope: ParentNode, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(button => button.textContent?.trim() === name || button.getAttribute("aria-label") === name);
  assert.ok(found, `missing ${name}`);
  return found;
}
function statusOf(host: HTMLElement): HTMLElement {
  const holder = host.querySelector<HTMLElement>("[data-intake-status]");
  assert.ok(holder);
  return holder;
}
const settle = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 0); }); });
async function press(button: HTMLButtonElement): Promise<void> {
  button.focus();
  await act(async () => { button.click(); });
  await settle();
}

describe("Intake keeps keyboard focus on a useful place", () => {
  it("moves focus to the announced status when Check rows disables and its answer is lost", async () => {
    const sent: IntakeRequest[] = [];
    const host = await mountWorkspace(clientFor(() => FIXTURE_INTAKE_MAPPING, command => {
      sent.push(command);
      throw new Error("synthetic lost reply");
    }));
    const validate = buttonIn(host, "Check rows");
    await press(validate);
    const holder = statusOf(host);
    assert.equal(document.activeElement?.matches("[data-intake-status]"), true);
    assert.equal(validate.disabled, true);
    assert.match(holder.textContent ?? "", /No answer arrived May or may not be saved\. Check before repeating\./u);
    assert.equal(buttonIn(holder, "Check what happened").disabled, false);
    assert.equal(sent.length, 1);
  });

  it("moves Tab from the status to Close while every control below it waits", async () => {
    const host = await mountWorkspace(clientFor(() => FIXTURE_INTAKE_MAPPING, () => new Promise(() => undefined)));
    await press(buttonIn(host, "Check rows"));
    assert.equal(document.activeElement === statusOf(host), true);
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => { statusOf(host).dispatchEvent(tab); });
    assert.equal(tab.defaultPrevented, true);
    assert.equal(document.activeElement === buttonIn(host, "Close"), true);
  });

  it("offers safe guidance after repeated unavailable receipt checks and distinguishes a recorded refusal", async () => {
    const sent: IntakeRequest[] = [];
    const reads: string[] = [];
    let receiptAvailable = false;
    const host = await mountWorkspace(clientFor(url => {
      if (!url.includes("/commands/")) return FIXTURE_INTAKE_MAPPING;
      reads.push(url);
      return receiptAvailable
        ? { state: "recorded", appliedVersion: null, request: sent[0], result: refusal(sent[0]) }
        : { state: "unavailable" };
    }, command => {
      sent.push(command);
      throw new Error("synthetic lost reply");
    }));
    const validate = buttonIn(host, "Check rows");
    await press(validate);
    const holder = statusOf(host);
    const receiptUrl = `http://intake.test/api/v1/intake/${FIXTURE_INTAKE_MAPPING.intakeSessionId}/commands/${sent[0].commandId}`;
    for (const count of [1, 2]) {
      await press(buttonIn(holder, "Check what happened"));
      assert.match(holder.textContent ?? "", /May or may not be saved\. Check before repeating\./u);
      assert.doesNotMatch(holder.textContent ?? "", /Nothing was saved|Relay refused this step/u);
      assert.equal(validate.disabled, true);
      assert.equal(buttonIn(holder, "Check what happened").disabled, false);
      assert.equal(sent.length, 1);
      assert.deepEqual(reads, Array.from({ length: count }, () => receiptUrl));
    }
    receiptAvailable = true;
    await press(buttonIn(holder, "Check what happened"));
    assert.match(holder.textContent ?? "", /Relay refused this step/u);
    assert.match(holder.textContent ?? "", /Nothing was saved/u);
    assert.doesNotMatch(holder.textContent ?? "", /Check what happened|May or may not be saved/u);
    assert.equal(validate.disabled, false);
    assert.equal(sent.length, 1);
    assert.deepEqual(reads, [receiptUrl, receiptUrl, receiptUrl]);
  });

  it("holds focus on the status while Check rows waits, then returns it once the answer is confirmed", async () => {
    let session = FIXTURE_INTAKE_MAPPING;
    let release!: () => void;
    const host = await mountWorkspace(clientFor(() => session, command => new Promise(resolve => {
      release = () => {
        session = validated();
        resolve(applied(command));
      };
    })));
    const validate = buttonIn(host, "Check rows");
    await press(validate);
    assert.equal(document.activeElement?.matches("[data-intake-status]"), true);
    await act(async () => { release(); });
    await settle();
    assert.equal(buttonIn(host, "Check rows again").disabled, false);
    assert.equal(document.activeElement?.textContent?.trim(), "Check rows again");
  });

  it("leaves focus where the operator moved it when a held answer arrives late", async () => {
    let release!: () => void;
    const host = await mountWorkspace(clientFor(() => FIXTURE_INTAKE_MAPPING, command => new Promise(resolve => {
      release = () => resolve(refusal(command));
    })));
    await press(buttonIn(host, "Check rows"));
    const holder = statusOf(host);
    assert.equal(document.activeElement?.matches("[data-intake-status]"), true);
    assert.match(holder.textContent ?? "", /Waiting for Relay to answer/u);
    const close = buttonIn(host, "Close");
    close.focus();
    await act(async () => { release(); });
    await settle();
    assert.match(holder.textContent ?? "", /Relay refused this step/u);
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Close");
  });

  it.each([false, true])("reloads a conflict without replay and preserves manual focus=%s", async (moveFocus) => {
    const before = validated();
    const reads: string[] = [];
    const sent: IntakeRequest[] = [];
    let release!: () => void;
    const host = await mountWorkspace(clientFor(url => {
      reads.push(url);
      if (sent.length === 0) return before;
      return new Promise(resolve => {
        release = () => resolve({ ...before, expectedVersion: before.expectedVersion + 2 });
      });
    }, command => {
      sent.push(command);
      return { state: "conflict", commandId: command.commandId, currentVersion: command.target.expectedVersion + 2, message: "Synthetic conflict." };
    }));
    await press(buttonIn(host, "Check rows again"));
    assert.match(statusOf(host).textContent ?? "", /The session changed elsewhere/u);
    assert.equal(document.activeElement?.matches("[data-intake-status]"), true);
    assert.match(statusOf(host).textContent ?? "", /Nothing was saved/u);
    const readsBefore = reads.length;
    await press(buttonIn(statusOf(host), "Reload the session"));
    assert.equal(sent.length, 1);
    assert.equal(reads.length, readsBefore + 1);
    assert.equal(reads.at(-1), reads[0]);
    assert.match(statusOf(host).textContent ?? "", /Reading the latest session/u);
    assert.equal(document.activeElement?.matches("[data-intake-status]"), true);
    assert.equal(buttonIn(host, "Check rows again").disabled, true);
    if (moveFocus) buttonIn(host, "Close").focus();
    await act(async () => { release(); });
    await settle();
    assert.equal(sent.length, 1);
    assert.equal(reads.length, readsBefore + 1);
    assert.equal(statusOf(host).textContent, "");
    assert.equal(buttonIn(host, "Check rows again").disabled, false);
    if (moveFocus) assert.equal(document.activeElement?.getAttribute("aria-label"), "Close");
    else {
      assert.equal(document.activeElement?.matches('[aria-current="step"] button'), true);
      assert.match(document.activeElement?.textContent ?? "", /^2Rows$/u);
    }
  });
});
