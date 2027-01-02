// @vitest-environment jsdom
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { operatorOcrFields } from "../../../../../src/models/ocr/review.js";
import { OcrOperatorPagesSchema } from "../../../../../src/models/ocr/review-record.js";
import { sameContactName } from "../../../../../src/rules/ucpath/contact-differences.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { sourceFixture, submittedPage } from "../../../../support/fixtures/ocr/source-pages.js";
import { PDFDocument } from "@cantoo/pdf-lib";
import { act, createElement } from "react";
import * as dropdown from "../../../../../src/dashboard/ds/primitives/dropdown-menu.js";
import { afterEach, describe, it, vi } from "vitest";
import { CommandExecutor } from "../../../../../src/dashboard/app/commands/command-executor.js";
import { UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON } from "../../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { scaledMs } from "../../../../support/time-scale.js";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { COMPOSITION_DOCUMENT, COMPOSITION_EID, COMPOSITION_RECEIPT } from "../../../../support/helpers/separations-composition-data.js";
import type { LostSubmit } from "../../../../support/helpers/separations-journey-ucpath.js";
import { KRONOS_DONE_BY_HAND } from "../../../../support/helpers/separations-session-drivers.js";

const TITLE = "Did the termination save in UCPath?";
const FILED_ONCE = [String(UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON)];
const world = createRunJourneyWorld();
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
}, 60_000);

const saveCard = () => document.querySelector<HTMLFormElement>(`[data-decision-state="parked"] form[aria-label="${TITLE}"]`);
const answeredSave = () => document.querySelector<HTMLElement>('[data-decision-state="resolved"][data-answered="done"]');
const confirmDialog = () => document.querySelector<HTMLElement>('[role="alertdialog"], [role="dialog"]');
const confirmButton = () => buttonsIn(saveCard() ?? document.createElement("div")).find(button => button.textContent === "Confirm");

const separationSteps = {
  stepOmissions: [KRONOS_DONE_BY_HAND],
  selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
};
const stagesShown = (state: string) => [...document.querySelectorAll(`nav[aria-label="Run timeline"] li[data-stage="${state}"]`)]
  .map(cell => cell.querySelector("[aria-label]")?.getAttribute("aria-label")?.split(" · ").slice(0, 2));

async function runWithLostSubmit(lost: LostSubmit) {
  const initial = await world.open();
  initial.ucpath.startWithNoTransactions();
  initial.ucpath.loseNextSubmit(lost);
  const runId = await initial.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, separationSteps);
  if (lost === "crash") {
    await initial.waitFor(() => initial.ucpath.awaitingReceipt() || undefined, "the synthetic Submit to land before its receipt");
    assert.deepEqual(initial.ucpath.transactions(), [COMPOSITION_RECEIPT]);
    assert.equal(initial.stored.writes().find(write => write.task === "ucpath/create-termination")?.status, "attempting");
  }
  const relay = lost === "crash" ? await initial.restart("crash") : initial;
  await relay.waitingOnAnswer(runId, "parked-write");
  await relay.show(runId);
  assert.equal(new URLSearchParams(window.location.search).get("day"), relay.stored.runDay(runId));
  await relay.waitFor(() => saveCard()?.querySelector("input:not([disabled])"), "the save question to accept an answer");
  assert.deepEqual([stagesShown("parked"), stagesShown("active")], [[["UCPath transaction", "Parked"]], []], "the unanswered save is not the only current step");
  assert.deepEqual(relay.ucpath.clicks(), FILED_ONCE);
  const { facts } = await relay.queueRow(runId);
  assert.deepEqual(facts, { state: "present", value: [{ label: "EID", value: COMPOSITION_EID }] }, "the dates typed for the Kronos step done by hand are not shown as proven");
  return { ...relay, runId, termination: () => relay.stored.writes().find(write => write.task === "ucpath/create-termination") };
}

async function waitForCancelledCheck(relay: Awaited<ReturnType<typeof runWithLostSubmit>>, read: () => unknown, what: string) {
  try {
    await relay.waitFor(read, what);
  } catch (cause) {
    const commands = ["recheck-write", "resolve-write-absent"].map(type => ({
      type, states: relay.stored.runCommands(relay.runId, type).map(command => command.state),
    }));
    throw new Error(`Cancelled save answer audits ${JSON.stringify(commands)}`, { cause });
  }
}

type SaveJourney = Awaited<ReturnType<typeof runWithLostSubmit>>;
const notices = () => document.querySelector("[data-log-notices]");
const recovery = () => [...document.querySelectorAll('[data-slot="toast"]')]
  .find(toast => toast.textContent?.includes("not confirmed for 1 run"));

async function confirmCancelledAnswer(relay: SaveJourney, lost: LostSubmit) {
  if (lost === "landed") relay.worker.holdSearch();
  try {
    await relay.press(confirmDialog, lost === "landed" ? /^It saved$/u : /^It is not there$/u);
    if (lost === "landed") {
      await relay.waitFor(() => notices()?.textContent?.includes("Answer not confirmed yet") || undefined, "the pending save without proof");
      await relay.waitFor(() => [...document.querySelectorAll('[data-slot="toast-title"]')]
        .find(title => title.textContent === "Save answer not confirmed for 1 run"), "the unresolved save answer in Notifications");
      assert.equal((await relay.client.runDetail(relay.runId)).cancelledSaveSettlement, undefined);
    }
  } finally {
    if (lost === "landed") relay.worker.releaseSearch();
  }
}

async function checkSaveReceipt(relay: SaveJourney, lost: LostSubmit, executor: unknown, revision: number) {
  assert.ok(executor instanceof CommandExecutor);
  const type = lost === "landed" ? "answer-parked-write" : "resolve-write-absent";
  const retained = executor.retainedAttempts().find(({ request }) => request.type === type && request.target.runId === relay.runId);
  const request = retained?.request;
  assert.ok(request?.family === "run" && (request.type === "answer-parked-write" || request.type === "resolve-write-absent"));
  const expected = { runId: relay.runId, commandId: request.commandId, requestedBy: "local-operator",
    writeAttemptId: request.target.writeAttemptId, optionId: lost === "landed" ? "saved" : "not-saved" };
  const after = await relay.client.runDetail(relay.runId);
  assert.equal(after.rowRevision, revision);
  assert.deepEqual(after.cancelledSaveSettlement, expected);
  assert.ok(retained?.outcome?.kind === "confirmed");
  assert.deepEqual(retained.outcome.readback, expected);
  const storedType = lost === "landed" ? "recheck-write" : "resolve-write-absent";
  assert.deepEqual(relay.stored.runCommands(relay.runId, storedType), [{ commandId: request.commandId, state: "applied" }]);
}

async function openStatuses(scope: ParentNode = document) {
  const options = scope.querySelector('header[aria-label="Queue header"] button[aria-label^="Options"]');
  assert.ok(options);
  await act(async () => { options.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" })); });
  const status = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith("Status"));
  assert.ok(status);
  await act(async () => {
    status.focus();
    status.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
  });
  return (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(item => item.textContent?.startsWith(label));
}

async function checkCancelledQueue(scope: ParentNode, relay: Awaited<ReturnType<typeof runWithLostSubmit>>) {
  const row = () => scope.querySelector(`[data-demo-row-id="${relay.runId}"]`);
  const hidden = () => scope.querySelector<HTMLButtonElement>(".queue-decisions");
  await relay.waitFor(() => row()?.textContent?.includes("Save unclear") || undefined, "the second Queue to show the unclear save");
  const option = await openStatuses(scope);
  const needs = option("Needs you or failed");
  assert.ok(needs);
  assert.equal(needs.textContent, "Needs you or failed1");
  assert.equal(option("Cancelled")?.textContent, "Cancelled1");
  if (needs.getAttribute("aria-checked") === "true") await act(async () => { needs.click(); });
  const done = option("Done");
  assert.ok(done);
  await act(async () => { done.click(); });
  await act(async () => { done.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })); });
  const button = await relay.waitFor(hidden, "the hidden save in the second Queue");
  assert.equal(button.textContent, "1 needs you");
  assert.ok(!row());
  await act(async () => { button.click(); });
  await relay.waitFor(() => row()?.textContent?.includes("Save unclear") || undefined, "the filtered save in the second Queue");
  assert.equal(scope.querySelector('[data-queue-band="cancelled"]')?.textContent, "Cancelled1");
  assert.ok(!hidden());
}

describe("a termination whose Submit did not confirm", () => {
  it("opens Logs after a crash during Submit and accepts the saved transaction without filing again", async () => {
    const relay = await runWithLostSubmit("crash");
    assert.deepEqual(relay.termination(), { task: "ucpath/create-termination", status: "parked", tries: 1 });
    assert.deepEqual(await relay.choose(saveCard, /^Saved in UCPath$/u, "Saved in UCPath"),
      ["Saved in UCPath", "Not saved, file it again", "Mark as failed"], "a parked run alone starts no worker for Check again");
    const missingDocument = "4445";
    const dryRun = await relay.start(separationsDescriptor.id, { documentNumber: missingDocument }, { ...separationSteps, dryRun: true });
    await relay.ends(dryRun, "failed");
    assert.equal(relay.stored.failures().find(row => row.runId === dryRun)?.nodeId, "resolve-action");
    await relay.show(relay.runId);
    await relay.waitFor(() => saveCard()?.querySelector("input:not([disabled])"), "the save question with an idle worker");
    assert.deepEqual(await relay.choose(saveCard, /^Saved in UCPath$/u, "Saved in UCPath"),
      ["Check again", "Saved in UCPath", "Not saved, file it again", "Mark as failed"]);
    assert.equal(confirmButton()?.disabled, true);
    await relay.type(saveCard, "Transaction number", COMPOSITION_RECEIPT);
    await relay.press(saveCard, new RegExp(`^Saved as ${COMPOSITION_RECEIPT}$`, "u"));
    await relay.waitFor(confirmDialog, "the recovered transaction to be confirmed");
    assert.deepEqual(relay.termination(), { task: "ucpath/create-termination", status: "parked", tries: 1 });
    await relay.press(confirmDialog, /^It saved$/u);
    await relay.ends(relay.runId, "done");
    assert.deepEqual(relay.termination(), { task: "ucpath/create-termination", status: "committed", tries: 1 });
    assert.deepEqual(relay.ucpath.clicks(), FILED_ONCE);
    assert.deepEqual(relay.ucpath.transactions(), [COMPOSITION_RECEIPT]);
  }, 180_000);

  it("shows a damaged Mark as failed record under Needs you without offering Cancel or filing again", async () => {
    const relay = await runWithLostSubmit("not-landed");
    const parked = relay.stored.parkedWrites();
    const writes = relay.stored.writes();
    assert.equal(parked.length, 1);
    const attempts = relay.stored.writeAttempts();
    const markFailed = () => relay.markFailed(relay.runId);
    await act(async () => relay.damageQueuedEnding(parked[0].writeIntentId, markFailed));
    const card = () => document.querySelector(`[data-demo-row-id="${relay.runId}"]`);
    const damage = "Mark as failed record is damaged";
    await relay.waitFor(() => card()?.textContent?.includes(damage) || undefined, "the damaged ending on the Queue card");
    const logs = () => document.querySelector('[aria-label="Selected run logs"]');
    await relay.press(logs, /^More actions$/u);
    const menu = await relay.waitFor(() => document.querySelector('[role="menu"]'), "the run menu");
    assert.match(menu.textContent ?? "", /Copy logs/u);
    assert.doesNotMatch(menu.textContent ?? "", /Cancel/u);
    await act(async () => { menu.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })); });
    const option = await openStatuses();
    const needsYou = option("Needs you or failed");
    assert.ok(needsYou);
    await act(async () => { needsYou.click(); });
    assert.equal(needsYou.getAttribute("aria-checked"), "true");
    const row = card();
    assert.ok(row);
    assert.ok(row.textContent?.includes(damage));
    assert.equal(document.querySelector('[data-queue-band="attention"]')?.textContent, "Needs you1");
    assert.equal(buttonsIn(row).some(button => /Cancel/u.test(button.getAttribute("aria-label") ?? button.textContent)), false);
    assert.deepEqual(relay.stored.runs(), [{ runId: relay.runId, state: "queued", outcome: null }]);
    assert.deepEqual(relay.stored.parkedWrites(), parked);
    assert.deepEqual(relay.stored.writes(), writes);
    assert.deepEqual(relay.stored.writeAttempts(), attempts);
    assert.deepEqual(relay.ucpath.clicks(), FILED_ONCE);
    assert.deepEqual(relay.ucpath.transactions(), []);
  }, 180_000);

  it("asks for the transaction number, then finishes the run without filing again", async () => {
    const relay = await runWithLostSubmit("landed");
    const text = saveCard()?.textContent ?? "";
    assert.match(text, /Submit did not confirm\. Check Smart HR Transactions/u);
    assert.match(text, /Answer/u);
    assert.doesNotMatch(text, /Write intent|Next step/u);
    assert.deepEqual(buttonsIn(saveCard() ?? document.createElement("div")).map(button => button.textContent), ["Saved in UCPath", "Confirm", "Cancel run"], "Cancel leaves the save question open");
    assert.equal(confirmButton()?.disabled, true);
    await relay.type(saveCard, "Transaction number", "SIM-042");
    assert.equal(confirmButton()?.disabled, true, "a value that is not a transaction number cannot be sent");
    await act(async () => { saveCard()?.requestSubmit(); });
    assert.ok(confirmDialog() === null, "Enter sends nothing while Confirm is disabled");
    await relay.type(saveCard, "Transaction number", COMPOSITION_RECEIPT);
    await act(async () => { saveCard()?.requestSubmit(); });
    await relay.waitFor(confirmDialog, "the saved answer to be confirmed");
    assert.deepEqual(relay.termination(), { task: "ucpath/create-termination", status: "parked", tries: 1 }, "nothing changes before the operator confirms");
    await relay.press(confirmDialog, /^It saved$/u);
    await relay.ends(relay.runId, "done");
    assert.match((await relay.waitFor(answeredSave, "the answered save question")).textContent ?? "", /Saved in UCPath/u);
    await relay.waitFor(() => stagesShown("parked").length === 0 || undefined, "the answered save to leave Parked");
    assert.deepEqual(relay.ucpath.clicks(), FILED_ONCE);
    assert.deepEqual(relay.ucpath.transactions(), [COMPOSITION_RECEIPT]);
    assert.deepEqual(relay.stored.writes().map(write => [write.status, write.tries]), [["observed-present", 1], ["committed", 1], ["committed", 1]]);
  }, 180_000);

  it("files once more after the operator says it did not save", async () => {
    const relay = await runWithLostSubmit("not-landed");
    assert.deepEqual(await relay.choose(saveCard, /^Saved in UCPath$/u, "Not saved, file it again"),
      ["Check again", "Saved in UCPath", "Not saved, file it again", "Mark as failed"]);
    assert.ok(saveCard()?.querySelector("input") === null, "Not saved asks for no transaction number");
    await relay.press(saveCard, /^Confirm$/u);
    await relay.waitFor(confirmDialog, "the absence to be confirmed");
    assert.deepEqual(relay.ucpath.clicks(), FILED_ONCE, "nothing is filed before the operator confirms");
    await relay.press(confirmDialog, /^It is not there$/u);
    await relay.ends(relay.runId, "done");
    assert.deepEqual(relay.ucpath.clicks(), [...FILED_ONCE, String(UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON)]);
    assert.deepEqual(relay.ucpath.transactions(), [COMPOSITION_RECEIPT]);
    assert.deepEqual(relay.termination(), { task: "ucpath/create-termination", status: "committed", tries: 2 });
  }, 180_000);

  it("counts a cancelled save until the operator answers it in Logs without reloading", async () => {
    const relay = await runWithLostSubmit("landed");
    const row = () => document.querySelector(`[data-demo-row-id="${relay.runId}"]`);
    const hidden = () => document.querySelector<HTMLButtonElement>(".queue-decisions");
    await relay.press(saveCard, /^Cancel run$/u);
    await relay.ends(relay.runId, "cancelled");
    await checkCancelledQueue(document, relay);
    await relay.waitFor(saveCard, "the save question after Cancel");
    await relay.waitFor(() => stagesShown("parked").length === 0 || undefined, "the cancelled run to leave Parked");
    await relay.type(saveCard, "Transaction number", COMPOSITION_RECEIPT);
    await relay.press(saveCard, new RegExp(`^Saved as ${COMPOSITION_RECEIPT}$`, "u"));
    await relay.press(confirmDialog, /^It saved$/u);
    await waitForCancelledCheck(relay, () => relay.termination()?.status === "committed" || undefined, "the original save to settle");
    const empty = `No ${separationsDescriptor.label} runs need your attention`;
    await relay.waitFor(() => document.querySelector('[aria-label="Queue"]')?.textContent?.includes(empty) || undefined,
      "the Separations Queue to finish filtering the answered run");
    assert.ok(!row());
    const after = await openStatuses();
    assert.equal(after("Needs you or failed")?.textContent, "Needs you or failed0");
    assert.equal(after("Cancelled")?.textContent, "Cancelled1");
    assert.ok(!hidden());
    assert.deepEqual(relay.stored.runs(), [{ runId: relay.runId, state: "terminal", outcome: "cancelled" }]);
    assert.deepEqual(relay.ucpath.clicks(), FILED_ONCE);
  }, 180_000);

  it("keeps a cancelled save in a second Queue through a stalled check and a check ending without proof", async () => {
    const relay = await runWithLostSubmit("landed");
    await relay.press(saveCard, /^Cancel run$/u);
    await relay.ends(relay.runId, "cancelled");
    await relay.waitFor(() => document.body.textContent?.includes("Run cancelled") || undefined, "the cancelled run in Logs");
    const before = await relay.queueRow(relay.runId);
    const parked = relay.stored.parkedWrites();
    await relay.type(saveCard, "Transaction number", COMPOSITION_RECEIPT);
    await relay.press(saveCard, new RegExp(`^Saved as ${COMPOSITION_RECEIPT}$`, "u"));
    relay.worker.holdSearch();
    let other: Awaited<ReturnType<typeof relay.secondWindow>>;
    let scope: Element;
    try {
      await relay.press(confirmDialog, /^It saved$/u);
      await waitForCancelledCheck(relay, () => relay.worker.searchHeld() || undefined, "the transaction check to stall");
      other = await relay.secondWindow();
      scope = await relay.waitFor(() => document.querySelectorAll("[data-app-root]")[1], "a second window");
      await checkCancelledQueue(scope, relay);
      const pending = await other.runSection(relay.runId, "parked-write");
      assert.ok(pending.section === "parked-write" && pending.payload.decision?.answer);
      assert.equal(pending.payload.decision.answer.optionId, "saved");
      relay.breakUcpath();
    } finally {
      relay.worker.releaseSearch();
    }
    await vi.waitFor(async () => {
      const ended = await other.runSection(relay.runId, "parked-write");
      assert.ok(ended.section === "parked-write" && ended.payload.decision);
      assert.equal(ended.payload.decision.answer, undefined);
    }, { timeout: scaledMs(30_000) });
    await checkCancelledQueue(scope, relay);
    const after = await relay.queueRow(relay.runId);
    assert.equal(after.rowRevision, before.rowRevision);
    assert.equal(after.needsSaveAnswer, true);
    assert.deepEqual(relay.stored.runs(), [{ runId: relay.runId, state: "terminal", outcome: "cancelled" }]);
    assert.deepEqual(relay.stored.parkedWrites(), parked);
    assert.deepEqual(relay.ucpath.clicks(), FILED_ONCE);
  }, 180_000);

  it.each(["landed", "not-landed"] as const)("answers a %s save after Cancel without resuming or submitting", async lost => {
    const relay = await runWithLostSubmit(lost);
    const parked = relay.stored.parkedWrites();
    await relay.press(saveCard, /^Cancel run$/u);
    await relay.ends(relay.runId, "cancelled");
    assert.deepEqual(relay.stored.parkedWrites(), parked);
    await relay.show(relay.runId);
    await relay.waitFor(saveCard, "the unanswered save on the cancelled run");
    assert.match(document.body.textContent ?? "", /Run cancelled/u);
    assert.match(document.body.textContent ?? "", /Save unclear/u);
    if (lost === "landed") {
      await relay.type(saveCard, "Transaction number", COMPOSITION_RECEIPT);
    } else {
      assert.deepEqual(await relay.choose(saveCard, /^Saved in UCPath$/u, "Not saved"), ["Check again", "Saved in UCPath", "Not saved"]);
    }
    await relay.press(saveCard, lost === "landed" ? new RegExp(`^Saved as ${COMPOSITION_RECEIPT}$`, "u") : /^Confirm$/u);
    await relay.waitFor(confirmDialog, "the answer to be confirmed");
    const logs = document.querySelector('[aria-label="Selected run logs"]');
    assert.ok(logs);
    assert.ok(logs.querySelector('button[aria-label="View data"]'));
    assert.equal((await relay.client.readProfileSession()).state, "active");
    const before = await relay.client.runDetail(relay.runId);
    const attempts = relay.stored.writeAttempts();
    const sent = vi.spyOn(globalThis, "fetch");
    const execute = vi.spyOn(CommandExecutor.prototype, "execute");
    await confirmCancelledAnswer(relay, lost);
    const status = lost === "landed" ? "committed" : "retryable";
    await waitForCancelledCheck(relay, () => relay.termination()?.status === status ? status : undefined, "the original attempt to settle");
    await relay.ends(relay.runId, "cancelled");
    assert.deepEqual(relay.termination(), { task: "ucpath/create-termination", status, tries: 1 });
    assert.deepEqual(relay.stored.writes(), [
      { task: "ucpath/delete-pending-terminations", status: "observed-present", tries: 1 },
      { task: "ucpath/create-termination", status, tries: 1 },
    ]);
    assert.equal(relay.stored.writeAttempts().length, 1);
    assert.deepEqual(relay.ucpath.clicks(), FILED_ONCE);
    assert.equal(relay.stored.runs().length, 1);
    await relay.waitFor(() => document.body.textContent?.includes("Run cancelled") || undefined, "the cancelled run after settlement");
    const recorded = await relay.waitFor(answeredSave, "the recorded answer in Logs");
    assert.match(recorded.textContent ?? "", lost === "landed" ? /Saved in UCPath/u : /Not saved/u);
    assert.ok(saveCard() === null);
    await relay.waitFor(() => notices() === null && recovery() === undefined || undefined, "the confirmed answer to clear Logs and Notifications");
    assert.ok(document.querySelector('[aria-label="Selected run logs"]') === logs);
    assert.ok(logs.querySelector('button[aria-label="View data"]'));
    assert.ok(logs.querySelector('[aria-label="Run data"]') === null);
    assert.ok(logs.querySelector('[aria-label="Run logs"]')?.contains(answeredSave()));
    assert.ok(document.querySelector('button[aria-label="Send the same answer again"]') === null);
    const posts = sent.mock.calls.filter(([url, init]) => new URL(url instanceof Request ? url.url : url).pathname === "/api/v1/commands" && init?.method === "POST");
    assert.equal(posts.length, 1);
    await checkSaveReceipt(relay, lost, execute.mock.contexts[0], before.rowRevision);
    assert.deepEqual(relay.stored.writeAttempts(), attempts);
    assert.deepEqual(relay.ucpath.transactions(), lost === "landed" ? [COMPOSITION_RECEIPT] : []);
  }, 180_000);

  it.each(["landed", "not-landed"] as const)("stops Rerun before Delete or Submit when the failed run’s save was %s", async lost => {
    const events: string[] = [];
    const focus = (node = document.activeElement) => node?.getAttribute("aria-label") ?? node?.getAttribute("role") ?? node?.localName;
    const original = dropdown.DropdownMenu;
    vi.spyOn(dropdown, "DropdownMenu").mockImplementation(props => createElement(original, {
      ...props, onOpenChange(open, details) {
        events.push(`${focus(details.trigger ?? null)} ${open ? "open" : "close"} ${details.reason} focus=${focus()}`);
        props.onOpenChange?.(open, details);
      },
    }));
    const relay = await runWithLostSubmit(lost);
    const saved = lost === "landed" ? [COMPOSITION_RECEIPT] : [];
    await relay.choose(saveCard, /^Saved in UCPath$/u, "Mark as failed");
    await relay.press(saveCard, /^Confirm$/u);
    const dialog = await relay.waitFor(confirmDialog, "the failure to be confirmed");
    events.length = 0;
    dialog.addEventListener("focusScope.autoFocusOnUnmount", () => events.push("dialog focus restoration"));
    assert.match(dialog.textContent ?? "", /Relay cannot save this record again/u);
    await relay.press(confirmDialog, /^Mark as failed$/u);
    await relay.ends(relay.runId, "failed");
    assert.deepEqual(relay.ucpath.clicks(), FILED_ONCE);
    assert.deepEqual(relay.ucpath.transactions(), saved);
    assert.deepEqual(relay.termination(), { task: "ucpath/create-termination", status: "parked", tries: 1 });

    const actions = () => document.querySelector<HTMLElement>('[role="group"][aria-label="Run actions"]');
    await relay.waitFor(() => saveCard() === null ? actions() : undefined, "the ended run");
    await relay.waitFor(() => confirmDialog() === null || undefined, "the confirmed failure to close");
    const trigger = () => document.querySelector<HTMLButtonElement>('[aria-label="Selected run logs"] button[aria-label="More actions"]');
    const menu = await relay.waitFor(trigger, "More actions"), region = () => document.querySelector('[aria-label="Selected run logs"]'), pressedIn = region();
    await act(async () => { menu.click(); });
    const rerun = await relay.waitFor(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Rerun"), "Rerun").catch(cause => {
      throw new Error(`More actions ${JSON.stringify({ events, focus: focus(), sameTrigger: trigger() === menu, sameRegion: region() === pressedIn, expanded: menu.ariaExpanded })}`, { cause });
    });
    assert.ok(actions()?.querySelector('button[aria-label="Retry"]') === null);
    const parked = relay.stored.parkedWrites();
    await act(async () => { rerun.click(); });
    if (lost === "landed") {
      const sweep = await relay.waitFor(() => [...document.querySelectorAll<HTMLInputElement>('input[role="switch"]')]
        .find(input => input.closest("label")?.textContent === "Include Check pending termination"), "the pending termination switch");
      assert.equal(sweep.checked, false);
      await act(async () => { sweep.click(); });
      assert.equal(sweep.checked, true);
    }
    await relay.press(confirmDialog, /^Next$/u);
    assert.equal(relay.stored.runs().length, 1);
    await relay.press(confirmDialog, /^Start (?:live )?run$/u);
    if (lost === "landed") {
      await relay.waitFor(() => document.querySelector('[aria-label="Repeat transaction warning"]'), "the repeat warning");
      assert.equal(relay.stored.runs().length, 1);
      await relay.press(confirmDialog, /^Start (?:live )?run again$/u);
    }
    await relay.waitFor(() => [...document.querySelectorAll('[role="dialog"]')].some(node => node.textContent?.includes("Rerun")) ? undefined : true,
      "the Rerun dialog to close");
    const next = await relay.waitFor(() => relay.stored.runs().find(run => run.runId !== relay.runId), "the new run");
    await relay.ends(next.runId, "failed");
    assert.deepEqual(relay.stored.failures().filter(row => row.runId === next.runId).map(row => row.code), ["EARLIER_SAVE_UNRESOLVED"]);
    if (lost === "landed") assert.equal(relay.stored.failures().find(row => row.runId === next.runId)?.nodeId, "clear-pending");
    await relay.press(() => document.querySelector(`[data-demo-row-id="${next.runId}"]`), /^Delete run$/u);
    await relay.press(confirmDialog, /^Delete run$/u);
    const refusal = await relay.waitFor(() => [...document.querySelectorAll('[role="alert"]')]
      .find(alert => alert.textContent?.startsWith("Could not delete")), "the refused deletion");
    assert.equal(refusal.textContent, "Could not delete: A save linked to this run is still unresolved. Resolve that save first");
    assert.ok(relay.stored.runs().some(run => run.runId === next.runId));
    assert.deepEqual(relay.stored.parkedWrites(), parked);
    assert.deepEqual(relay.ucpath.clicks(), FILED_ONCE);
    assert.deepEqual(relay.ucpath.transactions(), saved);
  }, 180_000);
});

type ContactRelay = Awaited<ReturnType<typeof world.open>>;

async function contactReview(relay: ContactRelay, runId: string, sourcePage: number, { name, phone }: { name: string; phone: string }) {
  const pages = OcrOperatorPagesSchema.parse([{ pageKind: "emergency-contact", sourcePage }]);
  const command = async (type: string, expectedRevision: number, payload: unknown) => {
    const result = await relay.client.executeCommand({ commandId: crypto.randomUUID(), requestedAt: systemClock.now().toISOString(),
      requestedBy: "local-operator", source: "dashboard", family: "ocr-review", type, target: { runId, expectedRevision }, payload });
    assert.equal(result.state, "applied", JSON.stringify(result));
  };
  await command("add-ocr-record", 1 + (sourcePage - 1) * 3, { pages });
  const section = await relay.client.runSection(runId, "review");
  assert.ok(section.section === "review" && section.payload.ocr);
  const { revision } = section.payload.ocr;
  const record = revision.records.at(-1);
  assert.ok(record);
  const [input] = sourceFixture().inputs;
  assert.ok(input);
  const sample = submittedPage(input, "Example, Manual");
  assert.ok(sample.record);
  const fields = operatorOcrFields(revision.seed, pages, { ...sample.record.answers,
    "employee.employeeId": { state: "read", raw: "10800001", confidence: 1 },
    "contact.name": { state: "read", raw: name, confidence: 1 },
    "contact.cellPhone": { state: "read", raw: phone, confidence: 1 },
  }, systemClock.now().toISOString());
  await command("correct-ocr-record", revision.revision, { recordId: record.recordId, fields, assertedEid: "10800001",
    contactAddress: { kind: "explicit", fields: { address1: "1 Example Street", address2: "Unit 2", city: "Example", state: "CA", postalCode: "90000", country: "United States" } } });
  await command("restore-ocr-record", revision.revision + 1, { recordId: record.recordId });
  return record.recordId;
}

async function approveContacts(relay: ContactRelay, name: string, phone = "2025550111", start: "review" | "queue" | "two pages" = "review") {
  vi.stubGlobal("crypto", webcrypto);
  await relay.client.readProfileSession();
  const roster = await relay.importSpreadsheet({ name: crypto.randomUUID(), sheet: "People", fields: ["eid", "fullName"], rows: [["10800001", "Example, Manual"]] });
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.setTitle(crypto.randomUUID());
  pdf.addPage([100, 200]);
  if (start === "two pages") pdf.addPage([100, 200]);
  const bytes = await pdf.save();
  const fileName = "Contacts.pdf";
  const { artifact } = await relay.client.uploadOcrSource({ fileName, bytes });
  const parent = await relay.start("emergency-contact", { document: artifact, fileName, readingId: crypto.randomUUID(),
    roster: null, reading: { kind: "subscription" }, extractWithOcr: false, onbaseFiling: "skip" }, { workbookReferences: [roster] });
  const owner = await relay.waitFor(() => relay.stored.parkedReview(parent), "the new contact review at the gate");
  const recordId = await contactReview(relay, owner, 1, { name, phone });
  if (start === "two pages") await contactReview(relay, owner, 2, { name, phone });
  if (start === "queue") {
    await relay.show(parent);
    const row = await relay.waitFor(() => document.querySelector<HTMLElement>(`[data-queue-record-id="${recordId}"]`), "the manual Queue record");
    await act(async () => { row.click(); });
    await relay.waitFor(() => document.querySelector(`[data-review-record-id="${recordId}"]`), "the selected record in Review");
    assert.equal(new URLSearchParams(window.location.search).get("run"), owner);
  } else await relay.show(parent, "review");
  await relay.press(() => document, /^Approve records$/u);
  await relay.waitFor(() => relay.stored.gateAnswers(owner).find(answer => answer.gateId === "approve-records"), "the approval");
  return parent;
}

async function linkedContactRefusal(relay: ContactRelay, status: string, markedFailed = false) {
  const refusal = await relay.waitFor(() => relay.stored.contactRefusals()[0], "the linked contact refusal");
  const saves = relay.stored.contacts();
  assert.equal(saves.length, 1);
  const [first] = saves;
  assert.ok(first);
  assert.equal(first.status, status);
  assert.equal(first.attempts, 1);
  assert.equal(refusal.earlier, first.id);
  assert.equal(relay.contact.submissions().length, 1);
  const section = await relay.client.runSection(refusal.runId, "failure");
  assert.ok(section.section === "failure" && section.payload.state === "available");
  assert.equal(section.payload.value.decision?.earlierRun?.runId, first.runId);
  const sentence = markedFailed ? "Ask support to check the earlier contact save"
    : status === "attempting" ? "Wait for the earlier contact save to finish" : "Answer the earlier contact save before trying again";
  assert.equal(section.payload.value.decision?.context, sentence);
  if (markedFailed || status === "attempting") return;
  await relay.show(refusal.runId);
  const link = await relay.waitFor(() => [...document.querySelectorAll("form a")].find(node => node.textContent === "Open the earlier run"), "the earlier save link");
  assert.ok(link instanceof HTMLAnchorElement);
  assert.equal(link.closest("form")?.querySelector("p")?.textContent, sentence);
  link.addEventListener("click", event => {
    event.preventDefault();
    window.history.pushState(window.history.state, "", link.href);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, { once: true });
  await act(async () => { link.click(); });
  const question = () => document.querySelector('[data-decision-state="parked"] form[aria-label="Did the emergency contact save in UCPath?"]');
  await relay.press(question, /^Confirm$/u);
  const dialog = await relay.waitFor(confirmDialog, "confirmation of the earlier contact save");
  assert.match(dialog.textContent ?? "", /It saved/u);
  assert.equal(relay.contact.submissions().length, 1);
  assert.equal(new URLSearchParams(window.location.search).get("run"), first.runId);
}

async function raceContacts(first: string, second: string) {
  const relay = await world.open();
  relay.contact.race();
  try {
    await approveContacts(relay, first);
    await relay.contact.firstStage(AbortSignal.timeout(scaledMs(30_000)));
    await approveContacts(relay, second, "2025550123");
    await linkedContactRefusal(relay, "attempting");
    assert.equal(relay.contact.staged().length, 2);
  } finally {
    relay.contact.release();
  }
  await relay.waitFor(() => relay.stored.contacts().find(row => row.status === "committed"), "the first Save to finish");
  assert.equal(relay.contact.submissions().length, 1);
}

describe("Emergency Contact approvals", () => {
  it.each(["parked", "marked failed"])("links a corrected phone approval to the %s save before another submit", async state => {
    const relay = await world.open();
    relay.contact.loseResponse();
    await approveContacts(relay, "Robin Example", "2025550111", state === "parked" ? "queue" : "review");
    const first = await relay.waitFor(() => relay.stored.contacts().find(row => row.status === "parked"), "the first unclear save");
    await relay.waitingOnAnswer(first.runId, "parked-write");
    if (state === "marked failed") {
      await relay.markFailed(first.runId);
      await relay.ends(first.runId, "failed");
    }
    await approveContacts(relay, "ROBIN   Example", "2025550123");
    await linkedContactRefusal(relay, "parked", state === "marked failed");
  }, 180_000);

  it("holds one Save after both workers stage canonically equivalent contact names", async () => {
    await raceContacts("René Example", "RENE\u0301 Example");
  }, 180_000);

  it("holds one Save when comma order and initial punctuation change", () => {
    assert.equal(sameContactName("Robin M. Example", "Example, Robin M"), true);
    assert.equal(sameContactName("Robin M. Example", "Example, Robin N"), false);
  }, 180_000);

  it.each(["Robin Example Jr", "Example, Robin, Jr."])("holds one Save when Robin Example, Jr. becomes %s", name => {
    assert.equal(sameContactName("Robin Example, Jr.", name), true);
    assert.equal(sameContactName("Robin Example, Sr.", name), false);
  }, 180_000);

  describe("successful approvals", () => {
    const evidence = (relay: ContactRelay) => ({
      saves: relay.stored.contacts().map(row => [row.status, row.attempts]),
      submissions: relay.contact.submissions().length,
    });
    async function successfulApprovals() {
      const relay = await world.open();
      await relay.ends(await approveContacts(relay, "Robin Example", "2025550111", "two pages"), "done");
      const repeated = evidence(relay);
      await relay.ends(await approveContacts(relay, "Jordan North"), "done");
      return { repeated, distinct: evidence(relay) };
    }

    let approvals: ReturnType<typeof successfulApprovals> | undefined;
    it("saves two different names for one employee once each", async () => {
      const { distinct } = await (approvals ??= successfulApprovals());
      assert.deepEqual(distinct.saves, [["committed", 1], ["committed", 1]]);
      assert.equal(distinct.submissions, 2);
    }, 180_000);

    it("saves a contact repeated on two pages of one approved form once", async () => {
      const { repeated } = await (approvals ??= successfulApprovals());
      assert.deepEqual(repeated.saves, [["committed", 1]]);
      assert.equal(repeated.submissions, 1);
    }, 180_000);
  });
});
