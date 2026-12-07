import assert from "node:assert/strict";
import { it } from "vitest";
import { BrowserSessionClosureUnprovedError } from "../../../../src/workflow-kit/session.js";
import { fakeHost, FINGERPRINT, open, PROFILE, settleAll, workerPipe } from "../../../support/helpers/backend/workflow-browser-host.js";

it("retries an exited worker's failed tab closure and frees its exclusive tab once the closure is proved", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  assert.equal((await worker.request(open("onbase"))).kind, "workflow-browser-response");
  host.control.closeTab = async () => { throw new Error("synthetic tab closure failure"); };
  worker.kill();
  await assert.rejects(worker.release(), BrowserSessionClosureUnprovedError);
  host.control.closeTab = async tab => { await tab.close(); };
  await worker.release();
  assert.equal(host.attachments[0]?.tab.closed, true);
  const next = workerPipe(host.server, "worker-two");
  next.raw();
  assert.equal((await next.request(open("onbase"))).kind, "workflow-browser-response");
  await host.server.close();
  assert.equal(host.launches[0]?.closed, true);
});

it("retains the lease of a refused open until a later tab closure is proved", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  host.control.openTab = async () => { host.control.identity = "replacement-claim"; };
  host.control.closeTab = async () => { throw new Error("synthetic tab closure refusal"); };
  const refused = await worker.request(open("onbase"));
  assert.ok(refused.kind === "workflow-browser-refused" && refused.reason === "closing-unproved");
  worker.kill();
  await assert.rejects(worker.release(), BrowserSessionClosureUnprovedError);
  host.control.closeTab = async tab => { await tab.close(); };
  await worker.release();
  await host.server.close();
});

it("retains a late attachment after its first detachment is refused", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  const arrived = Promise.withResolvers<void>(), attach = Promise.withResolvers<void>(), abort = new AbortController();
  host.control.attach = () => { arrived.resolve(); return attach.promise; };
  host.control.closeConnection = async () => { throw new Error("synthetic CDP detach refusal"); };
  const client = worker.client(() => undefined);
  const opening = client.open({ system: "onbase", fingerprint: FINGERPRINT, browserMode: "headless", profileDirectory: PROFILE,
    signal: abort.signal, timeoutMs: 1_000 });
  await arrived.promise;
  abort.abort();
  await assert.rejects(opening, /cancelled/u);
  attach.resolve();
  await settleAll();
  worker.kill();
  await assert.rejects(worker.release(), BrowserSessionClosureUnprovedError);
  host.control.closeConnection = async () => undefined;
  await worker.release();
  assert.equal(host.attachments[0]?.closed, true);
  await host.server.close();
});

it.each(["CDP detachment", "tab release"] as const)("recovers a hung %s after the close-proof deadline", async stage => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  assert.equal((await worker.request(open("onbase"))).kind, "workflow-browser-response");
  const hung = new Promise<never>(() => undefined);
  if (stage === "CDP detachment") host.control.closeConnection = () => hung;
  else host.control.closeTab = () => hung;
  worker.kill();
  const first = assert.rejects(worker.release(), BrowserSessionClosureUnprovedError);
  await settleAll();
  host.expire(1_000);
  await first;
  assert.equal(host.launches[0]?.closed, false);
  const retry = worker.release().then(() => "settled", () => "refused");
  await settleAll();
  host.expire(1_000);
  assert.equal(await retry, "settled");
  assert.equal(host.launches[0]?.closed, true);
  const next = workerPipe(host.server, "worker-two");
  next.raw();
  assert.equal((await next.request(open("onbase"))).kind, "workflow-browser-response");
  assert.equal(host.launches.length, 2);
});
