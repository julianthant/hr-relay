// @vitest-environment jsdom
import { IdleSessionSchedule, IDLE_REFRESH_MS } from "../../../../src/dashboard/surfaces/sessions/session-idle-model.js";
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createSessionPreviewPort } from "../../../../src/dashboard/surfaces/sessions/session-preview-port.js";
import { sessionCommandEffect } from "../../../../src/dashboard/surfaces/sessions/session-command-effect.js";
import type { SessionPreviewRequest } from "../../../../src/dashboard/surfaces/sessions/session-preview-contract.js";
import { sessionsFromDay, sessionWorkerAuthorityKey } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { DashboardDayWireSchema, type DashboardDayWire } from "../../../../src/models/dashboard/projection.js";
import { uuidOf } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { catalog, now, LIFETIME, NEXT_LIFETIME, basis, dayWith, applied, effectOf, harness } from "../../../support/helpers/dashboard/sessions-served-fixture.js";

it("uses canonical client transport and confirms the command's own applied reply once its served effect appears, without POST replay", async () => {
  const h = harness(); const request: SessionPreviewRequest = { id: uuidOf(8100), target: h.day().workerCards[0].workerId, action: "pause", authorityKey: sessionWorkerAuthorityKey(h.day().workerCards[0]) };
  h.effect(command => applied(command));
  assert.equal((await h.port.send(request)).state, "uncertain");
  assert.equal(h.sent.length, 1); assert.equal(h.gets.length, 1, "one readback of the applied reply");
  const command = h.sent[0]; const original = structuredClone(command);
  assert.equal((await h.port.check(request)).state, "uncertain", "no served effect yet");
  h.setDay(DashboardDayWireSchema.parse({ ...effectOf(h.day(), command), workerCards: effectOf(h.day(), command).workerCards.map(card => ({ ...card, state: "running" })) }));
  const result = await h.port.check(request); assert.equal(result.state, "confirmed"); assert.equal(result.data?.state, "ready");
  if (result.data?.state !== "ready") throw new Error("expected current data");
  assert.equal(result.data.workers[0].state, "running", "the latest served phase wins");
  assert.deepEqual(h.sent, [original]); assert(h.gets.length > 0); assert(h.gets.every(url => url.includes("/api/v1/dashboard?day=")));
  assert.equal((await h.port.send({ ...request, id: uuidOf(8101), authorityKey: sessionWorkerAuthorityKey(h.day().workerCards[0]) })).state, "confirmed", "next request reaches transport after exact Check releases lock");
  assert.equal(h.sent.length, 2);
});

it("never confirms a pending reply from a served effect that another command could have caused", async () => {
  const h = harness(); const request: SessionPreviewRequest = { id: uuidOf(8110), target: h.day().workerCards[0].workerId, action: "pause" };
  h.effect(command => ({ state: "pending", commandId: command.commandId }));
  assert.equal((await h.port.send(request)).state, "uncertain");
  const command = h.sent[0];
  h.setDay(DashboardDayWireSchema.parse({ ...h.day(), workerCards: h.day().workerCards.map(card => ({ ...card, directive: "pause" })) }));
  assert.equal(sessionCommandEffect(h.day(), command), true, "an unrelated pause shows the same directive");
  assert.equal((await h.port.check(request)).state, "uncertain"); assert.equal(h.sent.length, 1);
});

it.each(["actor", "client", "request"])("retains original uncertain attempt across %s replacement and A to B to A", async kind => {
  const h = harness(); let release!: (value: unknown) => void;
  h.effect(() => new Promise(resolve => { release = resolve; }));
  const request: SessionPreviewRequest = { id: uuidOf(8200), target: h.day().workerCards[0].workerId, action: "pause" };
  const pending = h.port.send(request); await Promise.resolve();
  const original = h.scope();
  h.setScope({ ...original, ...(kind === "actor" ? { actorId: "other" } : kind === "client" ? { client: harness().client } : { dayRequest: {} }) });
  h.setScope({ ...original, dayRequest: {} });
  release(applied(h.sent[0])); assert.equal((await pending).state, "uncertain");
  assert.equal(h.sent.length, 1);
});

it.each([0, 1])("adds to a verified roster of %s with one plan that starts the new members", async count => {
  const h = harness(dayWith(count));
  const result = await h.port.send({ id: uuidOf(8300), target: "add", action: "add", workflow: "person-lookup", count: 2, ordinal: 99 });
  assert.equal(result.state, "confirmed"); assert.equal(h.sent.length, 1);
  const plan = h.sent[0]; assert(plan.family === "worker-browser" && plan.type === "plan-worker-count");
  assert.equal(plan.target.expectedVersion, count === 0 ? 0 : 1); assert.equal(plan.payload.desiredWorkers, count + 2);
});

it("refuses missing pool with nonempty roster and keeps a lost Add response locked", async () => {
  const broken = harness({ ...dayWith(), workerPools: [] });
  const request: SessionPreviewRequest = { id: uuidOf(8400), target: "add", action: "add", workflow: "person-lookup", count: 2, ordinal: 5 };
  assert.equal((await broken.port.send(request)).state, "refused"); assert.equal(broken.sent.length, 0);
  const h = harness(dayWith(0)); h.effect(command => ({ state: "pending", commandId: command.commandId }));
  assert.equal((await h.port.send(request)).state, "uncertain");
  assert.equal((await h.port.check(request)).state, "uncertain"); assert.equal(h.sent.length, 1);
  await assert.rejects(h.port.send(request), /ALREADY_SUBMITTED/);
});

it("does not confirm an applied reply whose served effect is absent", async () => {
  const h = harness(); const card = h.day().workerCards[0];
  h.effect(command => applied(command));
  const request: SessionPreviewRequest = { id: uuidOf(8500), target: card.workerId, action: "pause" };
  assert.equal((await h.port.send(request)).state, "uncertain");
  const command = h.sent[0];
  assert.equal(sessionCommandEffect(h.day(), command), false);
  assert.equal((await h.port.check(request)).state, "uncertain"); assert.equal(h.sent.length, 1);
});

it.each(["stop", "remove"] as const)("confirms %s once the served member fence moves, preserving the newest phase", async action => {
  const h = harness(); let effected: DashboardDayWire | undefined;
  h.effect(command => {
    const next = effectOf(h.day(), command);
    effected = action === "stop" ? DashboardDayWireSchema.parse({ ...next, workerCards: next.workerCards.map(card => ({ ...card, state: "running" })) }) : next;
    return applied(command);
  });
  const request: SessionPreviewRequest = { id: uuidOf(8600), target: h.day().workerCards[0].workerId, action };
  assert.equal((await h.port.send(request)).state, "uncertain", "the applied reply is not yet served");
  if (action === "remove") {
    const day = h.day();
    const card = day.workerCards[0];
    h.setDay(DashboardDayWireSchema.parse({ ...day, workerCards: [], unavailableWorkerCards: [{
      member: card.member, workerId: card.workerId, availability: { state: "unavailable", reason: "worker-card-unavailable" },
    }] }));
    assert.equal((await h.port.check(request)).state, "uncertain", "an unavailable card still has a standing member");
  }
  assert(effected); h.setDay(effected);
  const result = await h.port.check(request); assert.equal(result.state, "confirmed"); assert.equal(h.sent.length, 1);
  assert.equal(result.data?.state, "ready");
  if (result.data?.state !== "ready") throw new Error("ready");
  assert.equal(result.data.workers.length, action === "remove" ? 0 : 1);
  if (action !== "remove") assert.equal(result.data.workers[0].state, "running");
});

it("refresh confirms only while the member keeps the lifetime it was sent to", async () => {
  const h = harness(); const card = h.day().workerCards[0];
  h.setDay(DashboardDayWireSchema.parse({ ...h.day(), workerCards: [{ ...card, browsers: [{ sessionId: uuidOf(9000), system: "ucpath", openedAt: now, observation: { state: "present", health: "authenticated", observedAt: now, browserMode: "headed", configFingerprint: "a".repeat(64) } }] }] }));
  h.effect(command => ({ state: "pending", commandId: command.commandId }));
  const request: SessionPreviewRequest = { id: uuidOf(8700), target: card.workerId, action: "refresh", browserIds: [uuidOf(9000)], nativeCommandIds: [uuidOf(8700)], authorityKey: sessionWorkerAuthorityKey(h.day().workerCards[0]) };
  assert.equal((await h.port.send(request)).state, "uncertain");
  const command = h.sent[0]; assert(command.family === "worker-browser" && command.type === "refresh-browser");
  assert.equal(command.target.lifetimeId, LIFETIME);
  const restarted = DashboardDayWireSchema.parse({ ...h.day(), workerCards: h.day().workerCards.map(next => ({ ...next, controls: basis(NEXT_LIFETIME) })) });
  assert.equal(sessionCommandEffect(restarted, command), false);
  assert.equal(sessionCommandEffect(h.day(), command), true);
  assert.equal((await h.port.check(request)).state, "uncertain", "an unchanged card is no proof that a pending refresh ran");
  assert.equal(h.sent.length, 1);
});

it("a worker audit that never answers ends at its deadline, and the next click on that worker reaches Relay", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const h = harness(); const card = h.day().workerCards[0];
    const request: SessionPreviewRequest = { id: uuidOf(8950), target: card.workerId, action: "pause" };
    h.effect(command => ({ state: "pending", commandId: command.commandId }));
    assert.equal((await h.port.send(request)).state, "uncertain");
    let readSignal: AbortSignal | null | undefined;
    const stalledRead = (signal?: AbortSignal | null): Promise<never> => { readSignal = signal; return new Promise(() => undefined); };
    h.auditBy((_id, signal) => stalledRead(signal));
    const checked = h.port.check(request);
    await vi.advanceTimersByTimeAsync(3000);
    assert.equal((await checked).state, "uncertain");
    assert.equal(readSignal?.aborted, true);
    await h.port.abandon?.(request);
    h.effect(command => applied(command));
    await h.port.send({ id: uuidOf(8951), target: card.workerId, action: "pause" });
    assert.equal(h.sent.length, 2, "the stalled check no longer holds the worker's lock");
  } finally { vi.useRealTimers(); }
});

it("an applied worker command whose Day read stalls ends at its deadline, and the next click on that worker reaches Relay", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const h = harness(); const card = h.day().workerCards[0];
    const request: SessionPreviewRequest = { id: uuidOf(8960), target: card.workerId, action: "pause" };
    let readSignal: AbortSignal | null | undefined;
    const stalledRead = (signal?: AbortSignal | null): Promise<never> => { readSignal = signal; return new Promise(() => undefined); };
    h.setRead((_day, signal) => stalledRead(signal));
    const sent = h.port.send(request);
    await vi.advanceTimersByTimeAsync(3000);
    assert.equal((await sent).state, "uncertain");
    assert.equal(readSignal?.aborted, true);
    await h.port.abandon?.(request);
    h.setRead(snapshot => snapshot);
    await h.port.send({ id: uuidOf(8961), target: card.workerId, action: "pause" });
    assert.equal(h.sent.length, 2, "the stalled Day read no longer holds the worker's lock");
  } finally { vi.useRealTimers(); }
});

it("new private port cannot confirm native success when shared executor retains an earlier authority", async () => {
  const h = harness(); const card = h.day().workerCards[0]; const request: SessionPreviewRequest = { id: uuidOf(8800), target: card.workerId, action: "pause" };
  h.effect(command => ({ state: "pending", commandId: command.commandId }));
  await h.port.send(request);
  h.setDay(effectOf(h.day(), h.sent[0]));
  h.setScope({ ...h.scope(), authority: {}, dayRequest: {} });
  const reopened = createSessionPreviewPort(() => ({ binding: h.binding(), catalog }));
  assert.equal((await reopened.check(request)).state, "uncertain");
  assert.equal(h.executor.retainedAttempts()[0].outcome?.kind, "uncertain"); assert.equal(h.sent.length, 1);
});

it("does not accept a plan whose served roster does not match the desired count", () => {
  const day = dayWith(); assert(day.workerAuthority.state === "present");
  const request = CommandRequestSchema.parse({ commandId: uuidOf(8900), family: "worker-browser", type: "plan-worker-count", requestedAt: now, requestedBy: "local-operator", source: "dashboard-sessions", target: { workflowId: "person-lookup", expectedVersion: 0 }, payload: { desiredWorkers: 2 } });
  const short = DashboardDayWireSchema.parse({ ...day, workerPools: [{ ...day.workerPools[0], desiredWorkers: 2, version: 2 }] });
  assert.equal(sessionCommandEffect(short, request), false);
  assert.equal(sessionCommandEffect(effectOf(day, request), request), true);
});

it("does not spawn after a proved plan when current pool authority is missing", async () => {
  const h = harness(dayWith(0));
  h.effect(command => {
    const next = effectOf(h.day(), command);
    h.setDay(DashboardDayWireSchema.parse({ ...next, workerPools: [], workerAuthority: { state: "unavailable", members: next.workerAuthority.members, reason: "pool missing" }, workerCards: [] }));
    return applied(command);
  });
  assert.equal((await h.port.send({ id: uuidOf(8970), target: "add", action: "add", workflow: "person-lookup", count: 2, ordinal: 50 })).state, "uncertain");
  assert.equal(h.sent.length, 1);
});

it("refreshes only observed physical sessions through required presentation slots and lists no windowless worker", async () => {
  const h = harness(); const card = h.day().workerCards[0];
  const physicalId = uuidOf(9100);
  const observed = { sessionId: physicalId, system: "crm", openedAt: now, observation: { state: "present", health: "authenticated", observedAt: now, browserMode: "headed", configFingerprint: "a".repeat(64) } };
  h.setDay(DashboardDayWireSchema.parse({ ...h.day(), workerCards: [{ ...card, browserRequirements: { state: "present", systems: ["crm", "ucpath"] }, browsers: [observed] }] }));
  const view = sessionsFromDay(h.day(), catalog, now); assert(view.state === "ready");
  assert.deepEqual(view.workers[0].browsers.map(browser => [browser.label, browser.state]), [["CRM", "ready"], ["UCPath", "unopened"]]);
  const requiredId = view.workers[0].browsers[1].id;
  assert.notEqual(requiredId, physicalId);
  const schedule = new IdleSessionSchedule(); schedule.sync(view, 0);
  const partial = schedule.due(IDLE_REFRESH_MS, () => false)[0]; assert(partial?.action === "refresh");
  assert.deepEqual(partial.browserIds, [physicalId], "only the observed CRM session is refreshed");
  const emptySchedule = new IdleSessionSchedule();
  emptySchedule.sync(sessionsFromDay(DashboardDayWireSchema.parse({ ...h.day(), workerCards: [{ ...h.day().workerCards[0], browsers: [] }] }), catalog, now), 0);
  assert.deepEqual(emptySchedule.due(IDLE_REFRESH_MS, () => false), [], "required-only slots cannot create a refresh");
  const refusal = await h.port.send({ id: uuidOf(9101), target: card.workerId, action: "refresh", browserIds: [requiredId], authorityKey: sessionWorkerAuthorityKey(h.day().workerCards[0]) });
  assert.equal(refusal.state, "refused"); assert.equal(h.sent.length, 0);
  const acknowledged = h.day();
  const acknowledgedView = sessionsFromDay(acknowledged, catalog, now);
  schedule.sync(acknowledgedView, IDLE_REFRESH_MS, { [card.workerId]: { request: partial, state: "pending", message: "awaiting readback" } });
  schedule.confirm(partial, IDLE_REFRESH_MS, acknowledgedView);
  assert.deepEqual(schedule.view(IDLE_REFRESH_MS)[card.workerId], { remainingMs: IDLE_REFRESH_MS, waiting: false }, "unopened UCPath does not block exact physical CRM rearm");
  h.setDay(DashboardDayWireSchema.parse({ ...h.day(), workerCards: [{ ...h.day().workerCards[0], browsers: [observed, { ...observed, sessionId: uuidOf(9102), system: "ucpath" }] }] }));
  const complete = new IdleSessionSchedule(); complete.sync(sessionsFromDay(h.day(), catalog, now), 0);
  const request = complete.due(IDLE_REFRESH_MS, () => false)[0]; assert(request?.action === "refresh");
  assert.deepEqual(request.browserIds, [physicalId, uuidOf(9102)].sort());
  assert(!request.browserIds.includes(requiredId));
  for (const state of ["failed", "starting"] as const) {
    const day = DashboardDayWireSchema.parse({ ...h.day(), workerCards: [{ ...card, state, browsers: [], browserRequirements: { state: "present", systems: ["ucpath", "kuali"] },
      ...(state === "failed" ? { endedAt: now, stopReason: "crashed" } : {}) }] });
    const view = sessionsFromDay(day, catalog, now); assert(view.state === "ready");
    assert.deepEqual(view.workers, [], `a ${state} worker with no open window has no card`);
  }
});
