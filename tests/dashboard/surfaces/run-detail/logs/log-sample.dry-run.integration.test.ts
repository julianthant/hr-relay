// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it, vi } from "vitest";
import * as resourceClient from "../../../../../src/dashboard/client/resource-client.js";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { personLookupDescriptor, separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { EXECUTOR_EID } from "../../../../support/helpers/executor-sessions.js";
import { COMPOSITION_DOCUMENT } from "../../../../support/helpers/separations-composition-data.js";
import { KRONOS_DONE_BY_HAND } from "../../../../support/helpers/separations-session-drivers.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const logs = () => document.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
const feed = () => logs()?.querySelector<HTMLElement>('[role="region"][aria-label="Run logs"]');
const previews = () => [...feed()?.querySelectorAll<HTMLElement>('[role="region"][aria-label="Full dry-run preview"]') ?? []];
const heading = () => logs()?.querySelector("header h2")?.textContent;
const queueTitle = (runId: string) => document.querySelector<HTMLElement>(`[data-demo-row-id="${runId}"] [data-demo-row-title]`);

const runTimeline = () => logs()?.querySelector('[aria-label="Run timeline"]');
const timelineStep = (startsWith: string) => [...runTimeline()?.querySelectorAll<HTMLElement>("[data-hover-label]") ?? []]
  .find(step => (step.getAttribute("aria-label") ?? "").startsWith(startsWith));
const stepRows = (label: string) => [...document.querySelectorAll<HTMLElement>(".log-step-card ol")]
  .find(list => list.getAttribute("aria-label") === `${label} substeps`);

async function checkCancelledGate(relay: Awaited<ReturnType<typeof world.open>>, runId: string) {
  const before = await relay.client.runDetail(runId);
  assert.equal(before.header.status, "cancelled");
  const gateStage = before.timeline.steps?.find(step => step.key === "identity-review");
  assert.ok(gateStage);
  assert.equal(gateStage.state, "blocked");
  assert.equal(gateStage.members.find(member => member.nodeId === "identity-approval")?.state, "blocked");
  assert.ok(before.timeline.events.some(event => event.native?.nodeId === "identity-approval" && event.state === "blocked"));
  assert.ok(before.timeline.steps?.some(step => step.state === "cancelled"));
  await relay.show(runId);
  await relay.press(() => logs()?.querySelector("header") ?? null, /^View logs$/u);
  const approval = await relay.waitFor(() => timelineStep("Approve · Identity approval · "), "the saved open identity gate");
  assert.ok(approval instanceof HTMLButtonElement, "the cancelled gate links to its feed entry");
  assert.match(approval.ariaLabel ?? "", /^Approve · Identity approval · Partly recorded(?: · |$)/u);
  assert.equal(approval.getAttribute("aria-current"), null);
  await act(async () => approval.focus());
  const steps = await relay.waitFor(() => stepRows("Identity approval"), "the identity review substeps");
  assert.match(steps.textContent ?? "", /Identity ApprovalPartly recorded/u);
  assert.match(feed()?.textContent ?? "", /Identity approval · Partly recorded/u);
  assert.doesNotMatch(feed()?.textContent ?? "", /Waiting/u);
  const after = await relay.client.runDetail(runId);
  assert.deepEqual([after.timeline, after.outcome], [before.timeline, before.outcome]);
}

async function checkRetainedGate(relay: Awaited<ReturnType<typeof world.open>>, runId: string, resolved: boolean) {
  const before = await relay.client.runDetail(runId);
  assert.equal(before.header.attempt, 2);
  assert.equal(before.header.status, "cancelled");
  const prior = before.timeline.events.filter(event => event.native?.nodeId === "identity-approval");
  assert.deepEqual(prior.map(event => [event.native?.attempt, event.state]), resolved ? [[1, "blocked"], [1, "done"]] : [[1, "blocked"]]);
  const gate = before.timeline.steps?.find(step => step.key === "identity-review");
  assert.equal(gate?.members.find(member => member.nodeId === "identity-approval")?.state, "pending");
  await relay.show(runId);
  await relay.press(() => logs()?.querySelector("header") ?? null, /^View logs$/u);
  const approval = await relay.waitFor(() => timelineStep("Approve · Identity approval · "), "the prior attempt's identity gate");
  assert.match(approval.ariaLabel ?? "", /^Approve · Identity approval · Upcoming(?: · |$)/u);
  assert.equal(approval.getAttribute("aria-current"), null);
  assert.ok(approval instanceof HTMLButtonElement, "the historical gate retains its feed link");
  await act(async () => approval.focus());
  const steps = await relay.waitFor(() => stepRows("Identity approval"), "the untouched identity review substeps");
  assert.equal(steps.closest(".log-step-card")?.querySelector(".log-step-card-meta")?.textContent, "Upcoming");
  const member = [...steps.querySelectorAll("li")].find(row => row.textContent?.startsWith("Identity Approval"));
  assert.equal(member?.textContent, "Identity Approval");
  const text = feed()?.textContent ?? "";
  assert.match(text, /Identity approval · Wait recorded in an earlier attempt/u);
  assert.equal(/Identity approval · Done/u.test(text), resolved);
  assert.doesNotMatch(text, /Waiting|Identity approval · Partly recorded/u);
  const after = await relay.client.runDetail(runId);
  assert.deepEqual([after.timeline, after.outcome], [before.timeline, before.outcome]);
}

async function checkCancelledLookup(relay: Awaited<ReturnType<typeof world.open>>, runId: string, explicit: boolean) {
  const before = await relay.client.runDetail(runId);
  await relay.show(runId);
  await relay.press(() => logs()?.querySelector("header") ?? null, /^View logs$/u);
  const search = await relay.waitFor(() => timelineStep("Search for person"), "the saved Search for person step");
  assert.match(search.ariaLabel ?? "", explicit ? / · Partly recorded/u : / · Cancelled/u);
  assert.equal(search.getAttribute("aria-current"), null);
  assert.match(timelineStep("Cross-check identity")?.ariaLabel ?? "", explicit ? / · Cancelled/u : / · Upcoming/u);
  assert.match(timelineStep("Read employment status")?.ariaLabel ?? "", / · Upcoming/u);
  await act(async () => search.focus());
  const steps = await relay.waitFor(() => stepRows("Search for person"), "the search substeps");
  assert.match(steps.textContent ?? "", /Resolve UCPath identityPartly recorded/u);
  assert.match(feed()?.textContent ?? "", /Resolve UCPath identity · Partly recorded/u);
  assert.doesNotMatch(feed()?.textContent ?? "", /Resolve UCPath identity · Running/u);
  const after = await relay.client.runDetail(runId);
  assert.deepEqual([after.timeline, after.outcome], [before.timeline, before.outcome]);
}

it("shows the saved start without a finish on the ended run and preserves recorded outcomes", async () => {
  const { endedLogsJourney } = await import("../../../../support/fixtures/dashboard/ended-logs-journey.js");
  const { runs, gateRuns, prepare } = endedLogsJourney();
  const relay = await world.open(undefined, undefined, prepare);
  assert.equal((await relay.client.readProfileSession()).state, "active");
  for (const { runId, explicit } of runs) await checkCancelledLookup(relay, runId, explicit);
  for (const { history, runId } of gateRuns) {
    if (history === "current") await checkCancelledGate(relay, runId);
    else await checkRetainedGate(relay, runId, history === "prior-resolved");
  }
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);

async function dryRunSeparation(relay: Awaited<ReturnType<typeof world.open>>) {
  return relay.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, {
    dryRun: true, stepOmissions: [KRONOS_DONE_BY_HAND],
    selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
  });
}

describe("the logs of a separations dry run", () => {
  it("end with what the run filled in and never submitted", async () => {
    const relay = await world.open();
    const before = relay.ucpath.transactions();
    const runId = await dryRunSeparation(relay);
    await relay.ends(runId, "done");
    await relay.show(runId);
    const preview = await relay.waitFor(() => previews().at(0), "the dry-run result");
    assert.equal(previews().length, 1);
    const transaction = await relay.waitFor(() => timelineStep("UCPath transaction"), "the UCPath transaction step");
    await act(async () => transaction.focus());
    const actions = await relay.waitFor(() => stepRows("UCPath transaction"), "the recorded transaction substeps");
    assert.match(actions.textContent ?? "", /File TerminationPreviewed/iu);
    const text = preview.textContent ?? "";
    const [exercised = 0, skipped = 0, unavailable = 0] = (/(\d+) exercised · (\d+) skipped(?: · (\d+) unavailable)?/u.exec(text) ?? []).slice(1).map(value => Number(value ?? 0));
    assert.ok(exercised >= 3, text);
    assert.equal(text.match(/Skipped/gu)?.length ?? 0, skipped);
    assert.equal(text.match(/Unavailable/gu)?.length ?? 0, unavailable, "every stage that needs a real submit says so");
    assert.equal(text.match(/Not clicked/gu)?.length, 3, text);
    assert.ok(preview.querySelector('[aria-label="Dry-run sample"]'), "a made-up transaction number is marked as a sample");
    const details = [...preview.querySelectorAll("dt span")].map(span => span.textContent);
    assert.equal(details.filter(detail => detail === "Filled, verified and captured without submitting").length, 3);
    const lastTime = [...feed()?.querySelectorAll("time") ?? []].at(-1);
    assert.ok(lastTime);
    assert.equal(lastTime.compareDocumentPosition(preview), Node.DOCUMENT_POSITION_FOLLOWING, "the result comes after the last step");
    assert.deepEqual(relay.ucpath.clicks(), []);
    assert.deepEqual(relay.ucpath.transactions(), before);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);

  it("waits for visible Run Detail before fetching captures and aborts unfinished reads on hide", async () => {
    const relay = await world.open();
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
