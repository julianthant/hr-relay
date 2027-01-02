// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { DashboardApp } from "../../../../../src/dashboard/app/dashboard-app.js";
import type { DashboardClient } from "../../../../../src/dashboard/client/index.js";
import * as resourceClient from "../../../../../src/dashboard/client/resource-client.js";
import { formatTimeWithSeconds } from "../../../../../src/dashboard/lib/date-format.js";
import { serverLocalDay } from "../../../../../src/dashboard/surfaces/shell/date-navigation-model.js";
import { DashboardStreamEnvelopeSchema } from "../../../../../src/models/dashboard/subscription.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { createDashboardAppMount } from "../../../../support/helpers/dashboard/dashboard-app-mount.js";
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
const data = () => logs()?.querySelector<HTMLElement>('[role="region"][aria-label="Run data"]');
const cover = () => logs()?.querySelector("[data-log-cover]");
const captureButton = 'button[aria-label^="Enlarge screenshot captured"]';
const capturePictures = (region: HTMLElement | null | undefined) =>
  [...region?.querySelectorAll<HTMLImageElement>('figure img[src^="blob:synthetic-capture-"]') ?? []];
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

const runTimeline = () => logs()?.querySelector('[aria-label="Run timeline"]');
const timelineStep = (startsWith: string) => [...runTimeline()?.querySelectorAll<HTMLElement>("[data-hover-label]") ?? []]
  .find(step => (step.getAttribute("aria-label") ?? "").startsWith(startsWith));
const stepRows = (label: string) => [...document.querySelectorAll<HTMLElement>(".log-step-card ol")]
  .find(list => list.getAttribute("aria-label") === `${label} substeps`);

it("sizes the loading timeline from the selected run's served step groups", async () => {
  const { endedLogsJourney } = await import("../../../../support/fixtures/dashboard/ended-logs-journey.js");
  const { runs, gateRuns, prepare } = endedLogsJourney();
  const [{ runId: separation }] = gateRuns;
  const [{ runId: lookup }] = runs;
  const relay = await world.open(undefined, undefined, prepare);
  const stored = relay.stored.runs();
  assert.equal((await relay.client.readProfileSession()).state, "active");
  const day = serverLocalDay((await relay.client.bootstrap()).serverClock);
  const { queueSurfaces } = await relay.client.dashboardDay(day);
  const pending = new Map<string, () => void>();
  const released = new Set<string>();
  const runDetail = vi.fn<DashboardClient["runDetail"]>((...args) => relay.client.runDetail(...args));
  const runSection = vi.fn<DashboardClient["runSection"]>((...args) => relay.client.runSection(...args));
  const client: DashboardClient = {
    ...relay.client,
    runDetail,
    runSection,
    subscribeDay: input => {
      const { rows } = input;
      assert.ok(rows);
      return relay.client.subscribeDay({ ...input, rows: { ...rows, apply(updates, revision) {
        rows.apply(updates.filter(update => {
          if (update.model !== "run-panel" || released.has(update.key)) return true;
          pending.set(update.key, () => rows.apply([update], revision));
          return false;
        }), revision);
      } } });
    },
  };
  const screen = createDashboardAppMount();
  const pathFor = (runId: string) => `/?day=${day}&run=${runId}`;
  const checkLoading = async (runId: string) => {
    const row = queueSurfaces.find(candidate => candidate.runId === runId);
    assert.ok(row);
    const release = await relay.waitFor(() => pending.get(runId), "the selected run's panel held at delivery");
    const loading = await relay.waitFor(() => logs()?.querySelector('[aria-label="Loading logs"]'), "the loading Logs region");
    assert.equal(loading.getAttribute("role"), "status");
    assert.equal(loading.getAttribute("aria-busy"), "true");
    assert.equal(logs()?.querySelectorAll('[aria-hidden="true"] > .log-strip > .log-cell').length, row.pipeline.length);
    assert.ok(runTimeline() === null);
    released.add(runId);
    await act(async () => release());
    await relay.waitFor(runTimeline, "the recorded timeline");
    assert.ok(logs()?.querySelector('[aria-label="Loading logs"]') === null);
    return row.pipeline.length;
  };
  window.history.replaceState(null, "", pathFor(separation));
  try {
    await screen.mountSurface(client, createElement(DashboardApp));
    const firstCount = await checkLoading(separation);
    assert.ok(firstCount > 4, "the grouped Separations timeline exceeds the fallback count");
    await act(async () => {
      const state = { hrDashboardRouteCursor: 1 };
      window.history.pushState(state, "", pathFor(lookup));
      window.dispatchEvent(new PopStateEvent("popstate", { state }));
    });
    assert.notEqual(await checkLoading(lookup), firstCount);
    assert.equal(runDetail.mock.calls.length, 0);
    assert.equal(runSection.mock.calls.length, 0);
    assert.deepEqual(relay.stored.runs(), stored);
    assert.deepEqual(relay.stored.writeAttempts(), []);
  } finally { await screen.dispose(); }
}, 180_000);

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

it("distinguishes served screenshots with the same time and label in Logs", async () => {
  const { endedLogsJourney } = await import("../../../../support/fixtures/dashboard/ended-logs-journey.js");
  const { runs, prepare, at } = endedLogsJourney({ captures: true });
  const run = runs.find(({ explicit }) => explicit);
  assert.ok(run);
  const relay = await world.open(undefined, undefined, prepare);
  const stored = relay.stored.runs();
  await relay.show(run.runId);
  await relay.press(() => logs()?.querySelector("header") ?? null, /^View logs$/u);
  const buttons = await relay.waitFor(() => {
    const current = [...feed()?.querySelectorAll<HTMLButtonElement>(captureButton) ?? []];
    return current.length === 2 ? current : undefined;
  }, "both recorded screenshots in Logs");
  const time = formatTimeWithSeconds(at);
  assert.deepEqual(buttons.map(button => button.getAttribute("aria-label")), [1, 2].map(
    index => `Enlarge screenshot captured at ${time}, UCPath · Browser · Capture ${index}`));
  await act(async () => buttons[1].click());
  const dialog = await relay.waitFor(() => document.querySelector('[role="dialog"]'), "the second screenshot viewer");
  const title = `UCPath · Browser · ${time} · Capture 2`;
  assert.equal(document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")?.textContent, title);
  assert.equal(dialog.querySelector('.log-image-viewport')?.getAttribute("aria-label"), `${title}, screenshot image`);
  assert.equal(dialog.querySelector('.log-dimensions')?.textContent, "3 × 2");
  assert.deepEqual(relay.stored.runs(), stored);
  assert.deepEqual(relay.stored.writeAttempts(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);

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

function trackPanelRefreshes(runId: string) {
  const refused = new Set<number>();
  const updates = new Map<number, { state: "available" | "refused"; title: string }>();
  function replacePanel(block: string) {
    if (!block.includes('"model":"run-panel"')) return block;
    const lines = block.split("\n");
    const index = lines.findIndex(line => line.startsWith("data: "));
    assert.ok(index >= 0);
    const envelope = DashboardStreamEnvelopeSchema.parse(JSON.parse(lines[index].slice(6)));
    if (envelope.type !== "change" && envelope.type !== "snapshot") return block;
    const rows = envelope.rows.map(row => {
      if (row.model !== "run-panel" || row.key !== runId || row.value.state !== "available") return row;
      const { rowRevision, header } = row.value.detail;
      const refuse = refused.has(rowRevision);
      updates.set(rowRevision, { state: refuse ? "refused" : "available", title: header.title });
      if (!refuse) return row;
      return { ...row, value: { state: "refused", error: { state: "error", code: "DASHBOARD_READ_FAILED",
        message: ERROR_CATALOG.DASHBOARD_READ_FAILED.text, retryable: true } } };
    });
    lines[index] = `data: ${JSON.stringify(DashboardStreamEnvelopeSchema.parse({ ...envelope, rows }))}`;
    return lines.join("\n");
  }
  return {
    refused,
    updates,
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
  const settled = new Set<AbortSignal>();
  let delayReply = true, urls = 0;
  vi.stubGlobal("URL", class FixtureURL extends URL {
    static createObjectURL() { return `blob:synthetic-capture-${++urls}`; }
    static revokeObjectURL(url: string) { revoked(url); }
  });
  const createResourceClient = resourceClient.createResourceClient;
  const clientFactory = vi.spyOn(resourceClient, "createResourceClient").mockImplementation((transport, session, origin) => {
    const real = createResourceClient(transport, session, origin);
    return { ...real, async fetchAuthenticatedResource(url, signal) {
      try {
        const loaded = await real.fetchAuthenticatedResource(url, signal);
        delivered.set(loaded.url, new URL(url, origin).pathname);
        return loaded;
      } finally { settled.add(signal); }
    } };
  });
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.origin !== relayOrigin) return fetchFromRelay(input, init);
    if (stream !== undefined && target.pathname === "/api/v1/commands" && init?.method === "POST") {
      assert.ok(new Headers(init.headers).has("x-relay-session"), "the rename carries the authenticated session");
    }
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
  return { requests, delivered, revoked, settled, clientFactory,
    release() {
      delayReply = false;
      reply.resolve();
    },
  };
}

async function renameForPanelRefresh(relay: Awaited<ReturnType<typeof world.open>>, runId: string,
  refresh: ReturnType<typeof trackPanelRefreshes>, { displayName, refuse }: { displayName: string; refuse: boolean }) {
  const { rowRevision: expectedVersion } = await relay.queueRow(runId);
  const revision = expectedVersion + 1;
  if (refuse) refresh.refused.add(revision);
  const commandId = crypto.randomUUID();
  const result = await relay.client.executeCommand({ commandId, requestedAt: systemClock.now().toISOString(),
    requestedBy: "local-operator", source: "queue", family: "run", type: "rename",
    target: { runId, expectedVersion }, payload: { displayName } });
  assert.ok(result.state === "applied", `rename returned ${result.state}`);
  assert.deepEqual(result.affectedTargets, [{ family: "run", runId }]);
  assert.ok(relay.stored.runCommands(runId, "rename").some(command => command.commandId === commandId && command.state === "applied"));
  const panel = await relay.waitFor(() => refresh.updates.get(revision), `the served panel at rename revision ${revision}`);
  assert.equal(panel.state, refuse ? "refused" : "available");
  assert.ok(!panel.title.includes(displayName), "the served detail title withholds the rename");
  const row = await relay.queueRow(runId);
  assert.equal(row.rowRevision, revision);
  assert.deepEqual(row.displayName, { state: "absent", reason: "the operator's display name is withheld because this run carries protected input" });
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
    const transaction = await relay.waitFor(() => timelineStep("UCPath transaction"), "the UCPath transaction step");
    await act(async () => transaction.focus());
    const actions = await relay.waitFor(() => stepRows("UCPath transaction"), "the recorded transaction substeps");
    assert.match(actions.textContent ?? "", /File TerminationPreviewed/iu);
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
    relay.ucpath.startWithNoTransactions();
    assert.deepEqual(relay.ucpath.transactions(), []);
    const runId = await dryRunSeparation(relay);
    await relay.ends(runId, "done");
    const stored = relay.stored.runs(), transactions = relay.ucpath.transactions();
    const refresh = trackPanelRefreshes(runId);
    const captures = trackCaptureReads(relay.origin, response => refresh.stream(response));
    using _clientFactory = captures.clientFactory;
    const windowState = captureWindow();
    using _visibility = windowState.visibility;
    const region = view === "data" ? data : feed;
    const other = view === "data" ? feed : data;
    const switchToView = view === "data" ? /^View data$/u : /^View logs$/u;
    const switchAway = view === "data" ? "View logs" : "View data";
    const viewControl = () => logs()?.querySelector<HTMLButtonElement>(`button[aria-label="${switchAway}"]`);
    try {
      await relay.show(runId);
      await relay.waitFor(() => logs()?.querySelector(captureButton), "the served capture");
      if (!viewControl()) await relay.press(logs, switchToView);
      await relay.waitFor(() => region()?.querySelector(captureButton), `the recorded capture in ${view}`);
      const originalHeading = await relay.waitFor(heading, "the detail heading");
      const originalQueueTitle = await relay.waitFor(() => queueTitle(runId)?.textContent, "the Queue title");
      assert.equal((await relay.client.readProfileSession()).state, "active");
      assert.ok(viewControl());
      assert.ok(cover() === null);
      assert.equal(captures.requests.length, 0);
      await windowState.show("visible");
      const pending = await relay.waitFor(() => captures.requests.find(request => request.status === 200), "the authenticated capture awaiting delivery");
      assert.equal(pending.signal.aborted, false);
      await renameForPanelRefresh(relay, runId, refresh, { displayName: "First refresh", refuse: true });
      await renameForPanelRefresh(relay, runId, refresh, { displayName: "Second refresh", refuse: true });
      await relay.waitFor(cover, "the failed-refresh cover");
      assert.equal(cover()?.textContent, "Could not load logs");
      assert.equal(viewControl()?.disabled, true);
      assert.ok(captures.requests.every(request => request.signal.aborted));
      const covered = captures.requests.length;
      await act(async () => { captures.release(); });
      await relay.waitFor(() => captures.requests.slice(0, covered).every(request => captures.settled.has(request.signal)) || undefined,
        "the aborted capture reads to settle after releasing the replies");
      assert.ok(cover());
      assert.equal(queueTitle(runId)?.textContent, originalQueueTitle);
      assert.equal(heading(), originalHeading);
      assert.equal(captures.requests.length, covered);
      assert.equal(captures.delivered.size, 0);
      assert.equal(captures.revoked.mock.calls.length, 0);
      assert.equal(capturePictures(region()).length, 0);
      assert.equal(capturePictures(other()).length, 0);

      await renameForPanelRefresh(relay, runId, refresh, { displayName: "Recovered run", refuse: false });
      await relay.waitFor(() => (!cover() && viewControl()?.disabled === false) || undefined, "the recovered run panel");
      assert.equal(queueTitle(runId)?.textContent, originalQueueTitle);
      assert.equal(heading(), originalHeading);
      const picture = await relay.waitFor(
        () => capturePictures(region()).find(image => captures.delivered.get(image.src) === pending.path), "the matching preview in the visible view");
      assert.ok(picture.isConnected);
      assert.equal(capturePictures(other()).length, 0);
      const resumed = captures.requests.slice(covered);
      assert.deepEqual(resumed.map(request => request.path).sort(), captures.requests.slice(0, covered).map(request => request.path).sort());
      assert.ok(resumed.some(request => request.path === pending.path && request.status === 200 && !request.signal.aborted));
      const source = picture.src;
      assert.ok(!captures.revoked.mock.calls.some(([url]) => url === source));
      await relay.show();
      await relay.waitFor(() => captures.revoked.mock.calls.some(([url]) => url === source) || undefined, "the recovered capture to release on close");
      assert.equal(captures.revoked.mock.calls.filter(([url]) => url === source).length, 1);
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
