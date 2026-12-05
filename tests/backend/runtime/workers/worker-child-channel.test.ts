import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { WorkerLogChannelError } from "../../../../src/backend/storage/events/log-mutations.js";
import { createWorkerChildChannel, createWorkerLogChannel, type WorkerChildControlHandlers } from "../../../../src/backend/runtime/workers/worker-child-channel.js";
import type { WorkerChildMessage } from "../../../../src/backend/runtime/workers/worker-messages.js";
import { WorkerPoolError } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

const flush = () => new Promise<void>(resolve => { setImmediate(resolve); });

function channel(overrides: Partial<WorkerChildControlHandlers> = {}) {
  const clock = manualClock(new Date("2026-11-06T12:00:00.000Z")), sent: WorkerChildMessage[] = [], stops: string[] = [];
  let release: (() => void) | undefined;
  const handlers: WorkerChildControlHandlers = {
    refreshBrowser: async id => { await new Promise<void>(resolve => { release = resolve; }); return { browserSessionId: id }; },
    reopenBrowser: async id => ({ browserSessionId: id }),
    checkParkedWrite: async () => ({ state: "unknown" }),
    closeForRemoval: async () => null,
    pause: () => ({ directive: "pause" }),
    resume: () => ({ directive: "run" }),
    ...overrides,
  };
  const child = createWorkerChildChannel({ send: message => { sent.push(message); }, clock, handlers, onStop: reason => { stops.push(reason); } });
  let sequence = 0;
  const request = (body: unknown, requestId: string = randomUUID(), deadlineMs = 1_000, requestSequence = ++sequence) => {
    child.receive({ kind: "worker-request", requestId, sequence: requestSequence, sentAt: clock.now().toISOString(), deadlineMs, request: body });
    return requestId;
  };
  const directive = (kind: "worker-pause" | "worker-resume", requestId: string = randomUUID()) => {
    child.receive({ kind, requestId, sequence: ++sequence });
    return requestId;
  };
  const reply = (requestId: string) => {
    const message = sent.find(entry => entry.kind === "worker-reply" && entry.requestId === requestId);
    return message?.kind === "worker-reply" ? message.outcome : undefined;
  };
  const refusal = (requestId: string) => { const outcome = reply(requestId); return outcome?.state === "refused" ? outcome.code : undefined; };
  return { child, clock, sent, stops, request, directive, reply, refusal, release: () => release?.() };
}

it("runs one control at a time and never beside a claimed run, while pause and resume take no turn", async () => {
  const c = channel(), browser = randomUUID();
  const first = c.request({ type: "refresh-browser", browserSessionId: browser });
  assert.equal(c.child.beginRun(), false);
  const second = c.request({ type: "reopen-browser", browserSessionId: browser });
  assert.deepEqual(c.reply(second), { state: "refused", code: "WORKER_BUSY", message: "WORKER_BUSY" });
  const pause = c.directive("worker-pause"); await flush();
  assert.deepEqual(c.reply(pause), { state: "done", result: { directive: "pause" } });
  c.release(); await flush();
  assert.deepEqual(c.reply(first), { state: "done", result: { browserSessionId: browser } });
  assert.equal(c.child.beginRun(), true);
  const busy = c.request({ type: "close-for-removal" });
  assert.equal(c.reply(busy)?.state, "refused");
  const resume = c.directive("worker-resume"); await flush();
  assert.equal(c.reply(resume)?.state, "done");
  c.child.endRun();
  assert.equal(c.child.beginRun(), true);
});

it("replies with the refusal when a pause or resume handler throws", () => {
  const c = channel({ pause: () => { throw new WorkerPoolError("WORKER_BUSY"); }, resume: () => { throw new Error("boom"); } });
  assert.equal(c.refusal(c.directive("worker-pause")), "WORKER_BUSY");
  assert.equal(c.refusal(c.directive("worker-resume")), "INTERNAL_FAILURE");
});

it("refuses a replayed request and an expired request without running them", async () => {
  let checks = 0;
  const c = channel({ checkParkedWrite: async () => { checks += 1; return null; } });
  const id = c.request({ type: "check-parked-write", command: {} }); await flush();
  c.request({ type: "check-parked-write", command: {} }, id, 1_000, 1); await flush();
  const replies = c.sent.filter(message => message.kind === "worker-reply" && message.requestId === id);
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[1]?.kind === "worker-reply" && replies[1].outcome, { state: "refused", code: "WORKER_IPC_PROTOCOL_INVALID", message: "WORKER_IPC_PROTOCOL_INVALID" });
  const sentAt = c.clock.now().toISOString(); c.clock.advanceWall(2_000);
  const expired = randomUUID();
  c.child.receive({ kind: "worker-request", requestId: expired, sequence: 2, sentAt, deadlineMs: 1_000, request: { type: "check-parked-write", command: {} } });
  assert.equal(c.refusal(expired), "WORKER_REQUEST_EXPIRED");
  assert.equal(checks, 1);
});

it("replies with a handler's catalog code, INTERNAL_FAILURE otherwise, and fails loud on a malformed message", async () => {
  const c = channel({ closeForRemoval: async () => { throw new WorkerPoolError("WORKER_BUSY"); },
    reopenBrowser: async () => { throw new Error("private detail"); } });
  const waitingDuringRemoval = c.child.watchForWork();
  const coded = c.request({ type: "close-for-removal" }); await flush();
  assert.equal(waitingDuringRemoval.aborted, true);
  const waitingDuringReopen = c.child.watchForWork();
  const plain = c.request({ type: "reopen-browser", browserSessionId: randomUUID() }); await flush();
  assert.equal(waitingDuringReopen.aborted, true);
  assert.equal(c.refusal(coded), "WORKER_BUSY");
  assert.equal(c.refusal(plain), "INTERNAL_FAILURE");
  assert.equal(JSON.stringify(c.sent).includes("private detail"), false);
  assert.throws(() => { c.child.receive({ kind: "worker-request", requestId: "not-a-uuid" }); }, { code: "WORKER_IPC_PROTOCOL_INVALID" });
  c.child.receive({ kind: "worker-stop", reason: "shutdown", mode: "after-run" });
  assert.deepEqual(c.stops, ["shutdown"]);
});

it("names a catalog-coded error to the parent and sends nothing for any other error", () => {
  const c = channel();
  c.child.failed(Object.assign(new Error("x"), { code: "BROWSER_ROOT_UNAVAILABLE" }));
  assert.deepEqual(c.sent, [{ kind: "worker-failed", code: "BROWSER_ROOT_UNAVAILABLE" }]);
  c.child.failed(new Error("x"));
  c.child.failed(Object.assign(new Error("x"), { code: "NOT_A_CATALOG_CODE" }));
  assert.equal(c.sent.length, 1);
});

it("fails the log channel with a named error when a flush misses its deadline, ending every later flush", async () => {
  vi.useFakeTimers();
  try {
    const failures: WorkerLogChannelError[] = [], sent: unknown[] = [];
    const log = createWorkerLogChannel(error => { failures.push(error); });
    log.attach(message => { sent.push(message); });
    const drained = log.drain();
    const settled = assert.rejects(drained, (error: unknown) => error instanceof WorkerLogChannelError
      && error.code === "WORKER_LOG_CHANNEL_FAILED" && error.message === "worker-log-flush-deadline");
    await vi.advanceTimersByTimeAsync(4_999);
    assert.equal(failures.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    await settled;
    assert.equal(failures.length, 1);
    assert.equal(sent.length, 1);
    await assert.rejects(log.flush(), (error: unknown) => error === failures[0]);
  } finally { vi.useRealTimers(); }
});
