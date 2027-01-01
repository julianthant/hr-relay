// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it, vi } from "vitest";
import * as resourceClient from "../../../../../src/dashboard/client/resource-client.js";
import { DashboardStreamEnvelopeSchema } from "../../../../../src/models/dashboard/subscription.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { personLookupDescriptor, separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { EXECUTOR_EID } from "../../../../support/helpers/executor-sessions.js";
import { COMPOSITION_DOCUMENT } from "../../../../support/helpers/separations-composition-data.js";
import { KRONOS_DONE_BY_HAND } from "../../../../support/helpers/separations-session-drivers.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const logs = () => document.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
const feed = () => logs()?.querySelector<HTMLElement>('[role="region"][aria-label="Run logs"]');
const data = () => logs()?.querySelector<HTMLElement>('[role="region"][aria-label="Run data"]');
const cover = () => logs()?.querySelector("[data-log-cover]");
const captureButton = 'button[aria-label^="Enlarge screenshot captured"]';
const capturePictures = (region: HTMLElement | null | undefined) =>
  [...region?.querySelectorAll<HTMLImageElement>('figure img[src^="blob:synthetic-capture-"]') ?? []];
const previews = () => [...feed()?.querySelectorAll<HTMLElement>('[role="region"][aria-label="Full dry-run preview"]') ?? []];
const heading = () => logs()?.querySelector("header h2")?.textContent;
const queueTitle = (runId: string) => document.querySelector<HTMLElement>(`[data-demo-row-id="${runId}"] [data-demo-row-title]`);

async function dryRunSeparation(relay: Awaited<ReturnType<typeof world.open>>) {
  return relay.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, {
    dryRun: true, stepOmissions: [KRONOS_DONE_BY_HAND],
    selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
  });
}

async function enterRunName(relay: Awaited<ReturnType<typeof world.open>>, runId: string, name: string) {
  const title = await relay.waitFor(() => queueTitle(runId), "the run in the Queue");
  await act(async () => { title.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  await relay.type(() => document, "Run name", name);
  const field = await relay.waitFor(() => document.querySelector('input[aria-label="Run name"]'), "the name field");
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
}

function refusePanelRefreshes(runId: string) {
  let refusing = false, refusals = 0;
  function replacePanel(block: string) {
    if (!refusing || !block.includes('"model":"run-panel"')) return block;
    const lines = block.split("\n");
    const index = lines.findIndex(line => line.startsWith("data: "));
    assert.ok(index >= 0);
    const envelope = DashboardStreamEnvelopeSchema.parse(JSON.parse(lines[index].slice(6)));
    if (envelope.type !== "change") return block;
    const rows = envelope.rows.map(row => {
      if (row.model !== "run-panel" || row.key !== runId || row.value.state !== "available") return row;
      refusals++;
      return { ...row, value: { state: "refused", error: { state: "error", code: "DASHBOARD_READ_FAILED",
        message: ERROR_CATALOG.DASHBOARD_READ_FAILED.text, retryable: true } } };
    });
    lines[index] = `data: ${JSON.stringify(DashboardStreamEnvelopeSchema.parse({ ...envelope, rows }))}`;
    return lines.join("\n");
  }
  return {
    setRefusing(value: boolean) { refusing = value; },
    count: () => refusals,
    stream(response: Response) {
      assert.ok(response.body);
      const decoder = new TextDecoder(), encoder = new TextEncoder();
      let rest = "";
      return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, output) {
          const blocks = (rest + decoder.decode(chunk, { stream: true })).split("\n\n");
          rest = blocks.pop() ?? "";
          for (const block of blocks) output.enqueue(encoder.encode(`${replacePanel(block)}\n\n`));
        },
      })), response);
    },
  };
}

function trackCaptureReads(relayOrigin: string, stream?: (response: Response) => Response) {
  const reply = Promise.withResolvers<void>();
  const requests: { path: string; signal: AbortSignal; status?: number }[] = [];
  const fetchFromRelay = globalThis.fetch;
  const delivered = new Map<string, string>(), revoked = vi.fn<(url: string) => void>();
  let delayReply = true, urls = 0;
  vi.stubGlobal("URL", class FixtureURL extends URL {
    static createObjectURL() { return `blob:synthetic-capture-${++urls}`; }
    static revokeObjectURL(url: string) { revoked(url); }
  });
  const createResourceClient = resourceClient.createResourceClient;
  const clientFactory = vi.spyOn(resourceClient, "createResourceClient").mockImplementation((transport, session, origin) => {
    const real = createResourceClient(transport, session, origin);
    return { ...real, async fetchAuthenticatedResource(url, signal) {
      const loaded = await real.fetchAuthenticatedResource(url, signal);
      delivered.set(loaded.url, new URL(url, origin).pathname);
      return loaded;
    } };
  });
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.origin !== relayOrigin) return fetchFromRelay(input, init);
    if (stream !== undefined && target.pathname === "/events/v1") {
      const response = await fetchFromRelay(input, init);
      return response.ok ? stream(response) : response;
    }
    if (!target.pathname.startsWith("/artifacts/v1/")) return fetchFromRelay(input, init);
    assert.ok(init?.signal);
    const request: (typeof requests)[number] = { path: target.pathname, signal: init.signal };
    requests.push(request);
    const hold = delayReply;
    assert.ok(new Headers(init.headers).has("x-relay-session"), "the artifact request carries the authenticated session");
    const response = await fetchFromRelay(input, init);
    request.status = response.status;
    if (hold) await reply.promise;
    return response;
  });
  return { requests, delivered, revoked, clientFactory,
    release() { delayReply = false; reply.resolve(); },
  };
}

function captureWindow() {
  let state: DocumentVisibilityState = "hidden";
  const visibility = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
  return { visibility, show: (next: DocumentVisibilityState) => act(async () => {
    state = next;
    document.dispatchEvent(new Event("visibilitychange"));
  }) };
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
    const captures = trackCaptureReads(relay.origin);
    const { requests, delivered, revoked } = captures;
    using clientFactory = captures.clientFactory;
    const windowState = captureWindow();
    using _visibility = windowState.visibility;
    const show = windowState.show;
    const pictures = () => capturePictures(logs());
    try {
      await relay.show(runId);
      await relay.waitFor(() => logs()?.querySelector(captureButton), "the recorded capture");
      assert.equal(requests.length, 0);
      await show("visible");
      const unfinished = await relay.waitFor(() => requests.find(request => request.status === 200), "a real capture awaiting delivery");
      await show("hidden");
      assert.equal(unfinished.signal.aborted, true);
      const scheduled = requests.length;
      await act(async () => { captures.release(); });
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
    } finally { captures.release(); }
  }, 180_000);

  it.each(["data", "logs"] as const)("aborts an authenticated %s capture under a failed Logs refresh and resumes it in the visible view", async view => {
    const relay = await world.open();
    const runId = await dryRunSeparation(relay);
    await relay.ends(runId, "done");
    const stored = relay.stored.runs(), transactions = relay.ucpath.transactions();
    const refresh = refusePanelRefreshes(runId);
    const captures = trackCaptureReads(relay.origin, response => refresh.stream(response));
    using _clientFactory = captures.clientFactory;
    const windowState = captureWindow();
    using _visibility = windowState.visibility;
    const region = view === "data" ? data : feed;
    const other = view === "data" ? feed : data;
    const switchToView = view === "data" ? /^View data$/u : /^View logs$/u;
    const switchAway = view === "data" ? "View logs" : "View data";
    const viewControl = () => logs()?.querySelector(`button[aria-label="${switchAway}"]`);
    try {
      await relay.show(runId);
      await relay.waitFor(() => logs()?.querySelector(captureButton), "the served capture");
      if (!viewControl()) await relay.press(logs, switchToView);
      await relay.waitFor(() => region()?.querySelector(captureButton), `the recorded capture in ${view}`);
      assert.ok(viewControl());
      assert.equal(captures.requests.length, 0);
      await windowState.show("visible");
      const pending = await relay.waitFor(() => captures.requests.find(request => request.status === 200), "the authenticated capture awaiting delivery");
      assert.equal(pending.signal.aborted, false);
      refresh.setRefusing(true);
      await enterRunName(relay, runId, "First refresh");
      await relay.waitFor(() => refresh.count() || undefined, "the first served panel refusal");
      await relay.waitFor(() => queueTitle(runId)?.textContent === "First refresh" || undefined, "the first stored name in Queue");
      await enterRunName(relay, runId, "Second refresh");
      await relay.waitFor(cover, "the failed-refresh cover");
      assert.ok(refresh.count() >= 2);
      assert.equal(cover()?.textContent, "Could not load logs");
      assert.ok(captures.requests.every(request => request.signal.aborted));
      const covered = captures.requests.length;
      await act(async () => { captures.release(); });
      await relay.waitFor(() => queueTitle(runId)?.textContent === "Second refresh" || undefined, "the second stored name in Queue");
      assert.ok(cover());
      assert.equal(captures.requests.length, covered);
      assert.equal(captures.delivered.size, 0);
      assert.deepEqual(capturePictures(region()), []);
      assert.deepEqual(capturePictures(other()), []);

      refresh.setRefusing(false);
      await enterRunName(relay, runId, "Recovered run");
      await relay.waitFor(() => (!cover() && heading() === "Recovered run") || undefined, "the recovered run panel");
      assert.ok(viewControl());
      const picture = await relay.waitFor(
        () => capturePictures(region()).find(image => captures.delivered.get(image.src) === pending.path), "the matching preview in the visible view");
      assert.ok(picture.isConnected);
      assert.deepEqual(capturePictures(other()), []);
      const resumed = captures.requests.slice(covered);
      assert.deepEqual(resumed.map(request => request.path).sort(), captures.requests.slice(0, covered).map(request => request.path).sort());
      assert.ok(resumed.some(request => request.path === pending.path && request.status === 200 && !request.signal.aborted));
      assert.deepEqual(relay.stored.runs(), stored);
      assert.deepEqual(relay.stored.runCommands(runId, "rename").map(command => command.state), ["applied", "applied", "applied"]);
      assert.deepEqual(relay.stored.writeAttempts(), []);
      assert.equal(relay.stored.writeIntents(), 0);
      assert.deepEqual(relay.ucpath.clicks(), []);
      assert.deepEqual(relay.ucpath.transactions(), transactions);
    } finally { captures.release(); }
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
    await enterRunName(relay, runId, "April contacts");
    await relay.waitFor(() => heading() === "April contacts" ? true : undefined, "the new name in the logs");
    await relay.show(runId);
    await relay.waitFor(() => heading() === "April contacts" && queueTitle(runId)?.textContent === "April contacts" ? true : undefined, "the stored name after reopening");
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);
});
