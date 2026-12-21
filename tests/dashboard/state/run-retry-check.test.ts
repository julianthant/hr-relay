// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it } from "vitest";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { DashboardCommandRequestSchema, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import { selectiveOcrRetryFixture } from "../../support/fixtures/dashboard/standalone-ocr-roster.js";
import { authorityHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";

const ocr = selectiveOcrRetryFixture("lost");
const harness = authorityHarness(ocr.row.runId, ocr.row.updatedAt, ocr.profile.bootstrap);
const selection = { row: ocr.row, workflowLabel: "Standalone OCR" };
const OTHER_COMMAND = "838b193e-2d63-463c-9e7f-9f0691b65820";
const OTHER_RUN = "5a000000-0000-4000-8000-000000000009";

function logsButton(label: string) {
  return [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === label);
}

function recorded(commandId: string) {
  return { state: "recorded", commandId, target: ocr.source, successorRunId: ocr.replacementId };
}

function resultUrl(commandId: string) {
  const { runId, expectedVersion } = ocr.source;
  return `http://fixture.test/api/v1/run-commands/${commandId}/retry-result?runId=${runId}&expectedVersion=${expectedVersion}`;
}

function lostRetryClient(readDetail = ocr.retryReads.runDetail) {
  const sent: DashboardCommandRequest[] = [], reads: string[] = [], results: string[] = [];
  let answer: () => Promise<unknown> = async () => ({ state: "unavailable" });
  const served = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    assert.match(url, /\/retry-result\?/u, `unexpected request ${url}`);
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(init?.cache, "no-store");
    assert.ok(init?.signal);
    results.push(url);
    return Response.json(await answer());
  } });
  const client: DashboardClient = { ...served, runSection: ocr.retryReads.runSection,
    runDetail: async id => {
      if (sent.length > 0) reads.push(id);
      return readDetail(id);
    },
    executeCommand: async input => {
      sent.push(DashboardCommandRequestSchema.parse(input));
      return ocr.retryReads.executeCommand(input);
    } };
  return { client, sent, reads, results, answer: (next: () => Promise<unknown>) => { answer = next; } };
}

async function loseRetry(world: ReturnType<typeof lostRetryClient>) {
  const h = await harness(world.client, undefined, true);
  await h.render(selection);
  const retry = logsButton("Retry step");
  assert.ok(retry && !retry.disabled);
  await act(async () => { retry.click(); retry.click(); });
  assert.equal(world.sent.length, 1);
  assert.deepEqual(world.sent[0]?.target, ocr.source);
  assert.equal(h.outcomes.at(-1)?.kind, "uncertain");
  assert.equal(h.outcomes.at(-1)?.reply, undefined);
  assert.deepEqual([world.results, world.reads], [[], []]);
  assert.equal(logsButton("Retry step")?.disabled, true);
  assert.equal(logsButton("Replay exact decision"), undefined);
  const [command] = world.sent;
  assert.ok(command);
  return { h, command };
}

it("checks a lost Standalone OCR Retry reply through its recorded result on each explicit Check", async () => {
  const world = lostRetryClient();
  const { h, command } = await loseRetry(world);
  for (const proof of ["unavailable", "recorded"] as const) {
    world.answer(async () => proof === "recorded" ? recorded(command.commandId) : { state: "unavailable" });
    world.results.length = 0;
    const check = logsButton("Check outcome");
    assert.ok(check && !check.disabled);
    await act(async () => { check.click(); check.click(); });
    assert.deepEqual(world.results, [resultUrl(command.commandId)]);
    assert.deepEqual(world.reads, proof === "recorded" ? [ocr.row.runId, ocr.replacementId] : []);
    assert.equal(world.sent.length, 1);
    assert.equal(h.outcomes.at(-1)?.commandId, command.commandId);
    assert.equal(h.outcomes.at(-1)?.kind, proof === "recorded" ? "confirmed" : "uncertain");
    assert.equal(logsButton("Retry step")?.disabled, true);
    assert.equal(logsButton("Replay exact decision"), undefined);
  }
  assert.match(document.body.textContent ?? "", /Decision confirmed/u);
  assert.equal(logsButton("Check outcome"), undefined);
  assert.equal(world.sent.length, 1);
});

it.each([
  ["another command", (id: string) => ({ ...recorded(id), commandId: OTHER_COMMAND })],
  ["another source revision", (id: string) => ({ ...recorded(id), target: { ...ocr.source, expectedVersion: ocr.source.expectedVersion + 1 } })],
  ["another source run", (id: string) => ({ ...recorded(id), target: { ...ocr.source, runId: OTHER_RUN } })],
  ["the source as its successor", (id: string) => ({ ...recorded(id), successorRunId: ocr.source.runId })],
] as const)("keeps a lost Standalone OCR Retry uncertain when its recorded result names %s", async (_name, body) => {
  const world = lostRetryClient();
  const { h, command } = await loseRetry(world);
  world.answer(async () => body(command.commandId));
  const check = logsButton("Check outcome");
  assert.ok(check);
  await act(async () => check.click());
  assert.deepEqual(world.results, [resultUrl(command.commandId)]);
  assert.deepEqual(world.reads, []);
  assert.equal(world.sent.length, 1);
  assert.equal(h.outcomes.at(-1)?.kind, "uncertain");
  assert.equal(h.outcomes.at(-1)?.reply, undefined);
  assert.equal(logsButton("Retry step")?.disabled, true);
  assert.ok(logsButton("Check outcome"));
  assert.doesNotMatch(document.body.textContent ?? "", /Decision confirmed/u);
});

it.each(["wrong retryOf", "same attempt", "parented"] as const)("keeps recorded Retry uncertain with a successor showing %s", async evidence => {
  const world = lostRetryClient(selectiveOcrRetryFixture(evidence).retryReads.runDetail);
  const { h, command } = await loseRetry(world);
  world.answer(async () => recorded(command.commandId));
  const check = logsButton("Check outcome");
  assert.ok(check);
  await act(async () => check.click());
  assert.deepEqual(world.results, [resultUrl(command.commandId)]);
  assert.deepEqual(world.reads, [ocr.row.runId, ocr.replacementId]);
  assert.equal(world.sent.length, 1);
  assert.equal(h.outcomes.at(-1)?.kind, "uncertain");
  assert.equal(logsButton("Retry step")?.disabled, true);
  assert.ok(logsButton("Check outcome"));
  assert.doesNotMatch(document.body.textContent ?? "", /Decision confirmed/u);
});

it.each(["day", "view", "session"] as const)("ignores a recorded Retry result that arrives after the %s changes", async change => {
  const world = lostRetryClient();
  const { h, command } = await loseRetry(world);
  const held = Promise.withResolvers<unknown>();
  world.answer(() => held.promise);
  const check = logsButton("Check outcome");
  assert.ok(check);
  await act(async () => check.click());
  assert.equal(world.results.length, 1);
  assert.equal(logsButton("Check outcome"), undefined);
  const feedbackCount = h.outcomes.length;
  if (change === "session") {
    await act(async () => h.unmount());
    const fresh = lostRetryClient();
    const next = await harness(fresh.client, undefined, true);
    await next.render(selection);
    await act(async () => held.resolve(recorded(command.commandId)));
    assert.deepEqual([fresh.sent, fresh.results, fresh.reads, next.outcomes, world.reads], [[], [], [], [], []]);
    assert.equal(logsButton("Check outcome"), undefined);
    assert.equal(logsButton("Retry step")?.disabled, false);
    assert.equal(h.outcomes.length, feedbackCount);
    return;
  }
  if (change === "day") h.day = { state: "loading" };
  const view = change === "view" ? 1 : 0;
  await h.render(selection, view);
  if (change === "day") {
    h.day = { state: "loaded", value: ocr.profile.day };
    await h.render(selection, view);
  }
  await act(async () => held.resolve(recorded(command.commandId)));
  assert.deepEqual(world.reads, []);
  assert.equal(world.sent.length, 1);
  assert.equal(h.outcomes.length, feedbackCount);
  assert.equal(logsButton("Retry step")?.disabled, true);
  assert.doesNotMatch(document.body.textContent ?? "", /Decision confirmed/u);

  world.answer(async () => recorded(command.commandId));
  const current = logsButton("Check outcome");
  assert.ok(current);
  await act(async () => current.click());
  assert.equal(world.results.length, 2);
  assert.deepEqual(world.reads, [ocr.row.runId, ocr.replacementId]);
  assert.equal(h.outcomes.at(-1)?.kind, "confirmed");
  assert.equal(world.sent.length, 1);
});

it("rechecks the journal when successor proof arrived for an earlier Logs view", async () => {
  const started = Promise.withResolvers<void>();
  const successor = Promise.withResolvers<Awaited<ReturnType<DashboardClient["runDetail"]>>>();
  const world = lostRetryClient(id => {
    if (id !== ocr.replacementId) return ocr.retryReads.runDetail(id);
    started.resolve();
    return successor.promise;
  });
  const { h, command } = await loseRetry(world);
  world.answer(async () => recorded(command.commandId));
  const check = logsButton("Check outcome");
  assert.ok(check);
  await act(async () => { check.click(); await started.promise; });
  const feedbackCount = h.outcomes.length;
  await h.render(selection, 1);
  await act(async () => successor.resolve(await ocr.retryReads.runDetail(ocr.replacementId)));
  assert.equal(h.outcomes.length, feedbackCount);
  assert.doesNotMatch(document.body.textContent ?? "", /Decision confirmed/u);
  const current = logsButton("Check outcome");
  assert.ok(current);
  world.answer(async () => ({ state: "unavailable" }));
  await act(async () => current.click());
  assert.deepEqual(world.results, [resultUrl(command.commandId), resultUrl(command.commandId)]);
  assert.deepEqual(world.reads, [ocr.row.runId, ocr.replacementId]);
  assert.equal(h.outcomes.at(-1)?.kind, "uncertain");
  assert.equal(h.outcomes.at(-1)?.reply, undefined);
  assert.equal(logsButton("Retry step")?.disabled, true);
  assert.equal(world.sent.length, 1);
});

it.each(["actor", "revision", "trace"] as const)("refuses recovery of a retained Retry after a new day request changes the %s", async change => {
  const world = lostRetryClient();
  const { h, command } = await loseRetry(world);
  await h.render(selection);
  const earlierCheck = h.state?.checkOutcome;
  assert.ok(earlierCheck);
  h.dayRequest = {};
  if (change === "actor") h.actorId = "other-operator";
  const row = QueueSurfaceWireSchema.parse({ ...selection.row,
    ...(change === "revision" ? { rowRevision: selection.row.rowRevision + 1, actions: [] } : {}),
    ...(change === "trace" ? { traceId: "or-123456-abcd" } : {}) });
  await h.render({ ...selection, row });
  assert.equal(logsButton("Check outcome"), undefined);
  assert.equal(logsButton("Replay exact decision"), undefined);
  await act(async () => earlierCheck());
  assert.deepEqual([world.results, world.reads], [[], []]);
  assert.equal(world.sent.length, 1);
  if (change === "actor") return;
  await h.render(selection);
  world.answer(async () => recorded(command.commandId));
  const check = logsButton("Check outcome");
  assert.ok(check);
  await act(async () => check.click());
  assert.deepEqual(world.results, [resultUrl(command.commandId)]);
  assert.equal(h.outcomes.at(-1)?.kind, "confirmed");
  assert.equal(world.sent.length, 1);
});
