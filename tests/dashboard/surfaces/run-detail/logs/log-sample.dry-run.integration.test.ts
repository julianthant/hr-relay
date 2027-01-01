// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it, vi } from "vitest";
import * as resourceClient from "../../../../../src/dashboard/client/resource-client.js";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { personLookupDescriptor, separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { EXECUTOR_EID } from "../../../../support/helpers/executor-sessions.js";
import { buttonName, dialogControls } from "../../../../support/helpers/dashboard/run-start-dialog-controls.js";
import { COMPOSITION_DOCUMENT, COMPOSITION_EID, COMPOSITION_UCPATH_NAME } from "../../../../support/helpers/separations-composition-data.js";
import { KRONOS_DONE_BY_HAND } from "../../../../support/helpers/separations-session-drivers.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const logs = () => document.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
const feed = () => logs()?.querySelector<HTMLElement>('[role="region"][aria-label="Run logs"]');
const previews = () => [...feed()?.querySelectorAll<HTMLElement>('[role="region"][aria-label="Full dry-run preview"]') ?? []];
const heading = () => logs()?.querySelector("header h2")?.textContent;
const queueTitle = (runId: string) => document.querySelector<HTMLElement>(`[data-demo-row-id="${runId}"] [data-demo-row-title]`);

async function pressNext(relay: Awaited<ReturnType<typeof world.open>>) {
  const next = await relay.waitFor(() => {
    const matches = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .filter(button => buttonName(button) === "Next" || button.textContent?.trim() === "Next");
    if (matches.length === 0) return undefined;
    assert.equal(matches.length, 1, "expected exactly one Next button in the Run dialog");
    const [button] = matches;
    return button?.matches(":enabled:not([data-disabled], [aria-disabled=true])") ? button : undefined;
  }, "an enabled Next button in the Run dialog");
  await act(async () => { next.click(); });
}

async function dryRunSeparation(relay: Awaited<ReturnType<typeof world.open>>) {
  return relay.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, {
    dryRun: true, stepOmissions: [KRONOS_DONE_BY_HAND],
    selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
  });
}

describe("the logs of a separations dry run", () => {
  it("shows the filing position after manual identity from Start with zero writes", async () => {
    const relay = await world.open();
    relay.ucpath.startWithNoTransactions();
    await relay.show();
    await relay.press(() => document, /^Start run: Separations$/u);
    const kualiId = await relay.waitFor(() => document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea'), "the Kuali ID field");
    const dialog = dialogControls(async () => assert.fail("the dashboard owns the dialog"));
    await dialog.type(COMPOSITION_DOCUMENT);
    assert.equal(kualiId.value, COMPOSITION_DOCUMENT);
    await pressNext(relay);
    await dialog.press("Dry run");
    await dialog.press("Customize steps");
    await pressNext(relay);
    await dialog.press("Verify employee identity");
    await dialog.press("Read timecard");
    const manual = (step: string) => () => [...document.querySelectorAll("fieldset")]
      .find(group => group.querySelector("legend")?.textContent === `Manual values for ${step}`) ?? null;
    const identity = manual("Verify employee identity");
    const approval = manual("Approve identity");
    await relay.type(identity, "Employee ID", COMPOSITION_EID);
    await relay.type(identity, "Empl record", "0");
    await relay.type(identity, "Department", "000412 - Housing/Dining/Hospitality");
    await relay.type(identity, "Title code", "004921");
    await relay.type(identity, "Title", "STDT 2");
    await dialog.fill("Last day worked", KRONOS_DONE_BY_HAND.facts.lastDayWorked);
    await dialog.fill("Separation date", KRONOS_DONE_BY_HAND.facts.separationDate);
    await relay.type(approval, "Employee ID", COMPOSITION_EID);
    await relay.type(approval, "Name in UCPath", COMPOSITION_UCPATH_NAME);
    await relay.press(() => document.querySelector('[role="dialog"]'), /^Start dry run$/u);
    const run = await relay.waitFor(() => relay.stored.runs().at(0), "the submitted dry run");
    await relay.ends(run.runId, "done");
    await relay.show(run.runId);
    const preview = await relay.waitFor(() => previews().at(0), "the completed preview");
    const fields = [...feed()?.querySelectorAll("[data-log-field]") ?? []];
    assert.ok(fields.some(field => /Position number.*2345/u.test(field.textContent ?? "")), feed()?.textContent ?? "");
    assert.equal(preview.textContent?.match(/Not clicked/gu)?.length, 2);
    assert.deepEqual(relay.ucpath.clicks(), []);
    assert.deepEqual(relay.ucpath.transactions(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);

  it("end with what the run filled in and never submitted", async () => {
    const relay = await world.open();
    relay.ucpath.startWithNoTransactions();
    const before = relay.ucpath.transactions();
    assert.deepEqual(before, []);
    const runId = await dryRunSeparation(relay);
    await relay.ends(runId, "done");
    await relay.show(runId);
    const preview = await relay.waitFor(() => previews().at(0), "the dry-run result");
    assert.equal(previews().length, 1);
    const text = preview.textContent ?? "";
    const [exercised = 0, skipped = 0, unavailable = 0] = (/(\d+) exercised · (\d+) skipped(?: · (\d+) unavailable)?/u.exec(text) ?? []).slice(1).map(value => Number(value ?? 0));
    assert.ok(exercised >= 3, text);
    assert.equal(text.match(/Skipped/gu)?.length ?? 0, skipped);
    assert.equal(text.match(/Unavailable/gu)?.length ?? 0, unavailable, "every stage that needs a real submit says so");
    assert.equal(text.match(/Not clicked/gu)?.length, 2, text);
    assert.ok(preview.querySelector('[aria-label="Dry-run sample"]'), "a made-up transaction number is marked as a sample");
    const details = [...preview.querySelectorAll("dt span")].map(span => span.textContent);
    assert.equal(details.filter(detail => detail === "Filled, verified and captured without submitting").length, 2);
    assert.equal(details.filter(detail => detail === "Already in UCPath; the form was not staged.").length, 1);
    assert.equal(preview.querySelector('[aria-label="Check Pending Terminations"] dd')?.textContent, "Done");
    const lastTime = [...feed()?.querySelectorAll("time") ?? []].at(-1);
    assert.ok(lastTime);
    assert.equal(lastTime.compareDocumentPosition(preview), Node.DOCUMENT_POSITION_FOLLOWING, "the result comes after the last step");
    assert.deepEqual(relay.ucpath.clicks(), []);
    assert.deepEqual(relay.ucpath.transactions(), before);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);

  it("waits for visible Run Detail before fetching captures and aborts unfinished reads on hide", async () => {
    const relay = await world.open();
    relay.ucpath.startWithNoTransactions();
    assert.deepEqual(relay.ucpath.transactions(), []);
    const runId = await dryRunSeparation(relay);
    await relay.ends(runId, "done");
    const stored = relay.stored.runs(), transactions = relay.ucpath.transactions();
    const reply = Promise.withResolvers<void>();
    const requests: { path: string; signal: AbortSignal; status?: number }[] = [];
    const fetchFromRelay = globalThis.fetch;
    const delivered = new Map<string, string>(), revoked = vi.fn<(url: string) => void>();
    let visibility: DocumentVisibilityState = "hidden", delayReply = true, urls = 0;
    using _visibility = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    vi.stubGlobal("URL", class FixtureURL extends URL {
      static createObjectURL() { return `blob:synthetic-capture-${++urls}`; }
      static revokeObjectURL(url: string) { revoked(url); }
    });
    const createResourceClient = resourceClient.createResourceClient;
    using clientFactory = vi.spyOn(resourceClient, "createResourceClient").mockImplementation((transport, session, origin) => {
      const real = createResourceClient(transport, session, origin);
      return { ...real, async fetchAuthenticatedResource(url, signal) {
        const loaded = await real.fetchAuthenticatedResource(url, signal);
        delivered.set(loaded.url, new URL(url, origin).pathname);
        return loaded;
      } };
    });
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const target = new URL(input instanceof Request ? input.url : input);
      if (target.origin !== relay.origin || !target.pathname.startsWith("/artifacts/v1/")) return fetchFromRelay(input, init);
      assert.ok(init?.signal);
      const request: (typeof requests)[number] = { path: target.pathname, signal: init.signal };
      requests.push(request);
      const hold = delayReply;
      const response = await fetchFromRelay(input, init);
      request.status = response.status;
      if (hold) await reply.promise;
      return response;
    });
    const show = (next: DocumentVisibilityState) => act(async () => {
      visibility = next;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const pictures = () => [...logs()?.querySelectorAll<HTMLImageElement>('figure img[src^="blob:synthetic-capture-"]') ?? []];
    try {
      await relay.show(runId);
      await relay.waitFor(() => logs()?.querySelector('button[aria-label^="Enlarge screenshot captured"]'), "the recorded capture");
      assert.equal(requests.length, 0);
      await show("visible");
      const unfinished = await relay.waitFor(() => requests.find(request => request.status === 200), "a real capture awaiting delivery");
      await show("hidden");
      assert.equal(unfinished.signal.aborted, true);
      const scheduled = requests.length;
      delayReply = false;
      await act(async () => { reply.resolve(); });
      assert.equal(requests.length, scheduled);
      assert.equal(pictures().length, 0);
      assert.equal(delivered.size, 0);
      assert.equal(revoked.mock.calls.length, 0);
      await show("visible");
      const accepted = await relay.waitFor(() => pictures().find(image => delivered.get(image.src) === unfinished.path), "the requested capture after the window returns");
      assert.ok(requests.slice(scheduled).some(request => request.path === unfinished.path && request.status === 200));
      assert.ok(clientFactory.mock.calls.length > 0);
      const source = accepted.src;
      const releases = () => revoked.mock.calls.filter(([url]) => url === source).length;
      await show("hidden");
      await show("visible");
      assert.equal(accepted.isConnected, true);
      assert.equal(accepted.src, source);
      assert.equal(releases(), 0);
      await relay.show();
      await relay.waitFor(() => releases() ? true : undefined, "the closed run to release the displayed capture");
      assert.equal(releases(), 1);
      assert.deepEqual(relay.stored.runs(), stored);
      assert.deepEqual(relay.stored.writeAttempts(), []);
      assert.deepEqual(relay.ucpath.transactions(), transactions);
    } finally { reply.resolve(); }
  }, 180_000);

  it("show no result when the run failed", async () => {
    const relay = await world.open();
    relay.breakUcpath();
    const runId = await dryRunSeparation(relay);
    await relay.ends(runId, "failed");
    await relay.show(runId);
    await relay.waitFor(() => logs()?.querySelector('[data-decision-state="failed"]'), "the failure card");
    assert.equal(previews().length, 0);
    assert.doesNotMatch(document.body.textContent ?? "", /preview unavailable|did not complete/iu);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);
});

describe("the name in the logs header", () => {
  it("follows the name the operator gives the run in the Queue, also after reopening", async () => {
    const relay = await world.open();
    const runId = await relay.start(personLookupDescriptor.id, { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID });
    await relay.ends(runId, "done");
    await relay.show(runId);
    const title = await relay.waitFor(() => queueTitle(runId), "the run in the Queue");
    assert.notEqual(title.textContent, "April contacts");
    await act(async () => { title.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    await relay.type(() => document, "Run name", "April contacts");
    const field = await relay.waitFor(() => document.querySelector('input[aria-label="Run name"]'), "the name field");
    await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await relay.waitFor(() => heading() === "April contacts" ? true : undefined, "the new name in the logs");
    await relay.show(runId);
    await relay.waitFor(() => heading() === "April contacts" && queueTitle(runId)?.textContent === "April contacts" ? true : undefined, "the stored name after reopening");
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);
});
