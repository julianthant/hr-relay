import assert from "node:assert/strict";
import { it } from "vitest";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { BrowserSessionClosureUnprovedError } from "../../../../src/workflow-kit/session.js";
import { fakeHost, FINGERPRINT, fixtureCeremonyLease, open, PROFILE, settleAll, workerPipe } from "../../../support/helpers/backend/workflow-browser-host.js";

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
  host.control.closeConnection = async () => undefined;
  host.control.closeTab = tab => tab.close();
  const next = workerPipe(host.server, "worker-two");
  next.raw();
  assert.equal((await next.request(open("onbase"))).kind, "workflow-browser-response");
  assert.equal(host.launches.length, 2);
  await host.server.close();
});

it("keeps a partially initialized page in the refused worker's settlement", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  host.control.openTab = async () => { throw new Error("synthetic page setup failure"); };
  host.control.closeTab = async () => { throw new Error("synthetic tab closure refusal"); };
  const refused = await worker.request(open("onbase"));
  assert.ok(refused.kind === "workflow-browser-refused" && refused.reason === "closing-unproved");
  worker.kill();
  await assert.rejects(worker.release(), BrowserSessionClosureUnprovedError);
  host.control.openTab = async () => undefined;
  host.control.closeTab = tab => tab.close();
  await worker.release();
  await host.server.close();
});

it("drains a sibling before native recovery and fences an old detachment that answers after the replacement", async () => {
  const host = fakeHost(), worker = workerPipe(host.server), sibling = workerPipe(host.server, "worker-two");
  worker.raw();
  sibling.raw();
  assert.equal((await worker.request(open("onbase"))).kind, "workflow-browser-response");
  const other = await sibling.request(open("crm"));
  assert.ok(other.kind === "workflow-browser-response");
  const hung = Promise.withResolvers<void>(), stale = host.attachments[0]?.tab;
  host.control.closeConnection = tab => tab === stale ? hung.promise : Promise.resolve();
  worker.kill();
  const first = assert.rejects(worker.release(), BrowserSessionClosureUnprovedError);
  await settleAll();
  host.expire(1_000);
  await first;
  await assert.rejects(worker.release(), error => error instanceof BrowserSessionClosureUnprovedError
    && error.cause instanceof Error && /finish or stop the other workers/iu.test(error.cause.message));
  assert.equal(host.launches[0]?.closed, false);
  assert.equal((await sibling.request({ type: "release", attachment: other.id, closeTab: true })).kind, "workflow-browser-done");
  let proofAttempts = 0;
  host.control.closeBrowser = async () => { if (++proofAttempts === 1) throw new Error("synthetic native proof refusal"); };
  await assert.rejects(worker.release(), error => error instanceof BrowserSessionClosureUnprovedError
    && error.cause instanceof Error && /synthetic native proof refusal/u.test(error.cause.message));
  assert.equal(host.launches[0]?.closed, false);
  const retry = worker.release();
  assert.equal(worker.release(), retry);
  await retry;
  assert.equal(proofAttempts, 2);
  assert.equal((await sibling.request(open("onbase"))).kind, "workflow-browser-response");
  hung.resolve();
  await settleAll();
  assert.equal(host.launches[1]?.closed, false);
  assert.equal(host.attachments[2]?.tab.closed, false);
  await host.server.close();
});

it("settles a late proved detachment without retiring a live sibling's browser", async () => {
  const host = fakeHost(), worker = workerPipe(host.server), sibling = workerPipe(host.server, "worker-two");
  worker.raw();
  sibling.raw();
  assert.equal((await worker.request(open("onbase"))).kind, "workflow-browser-response");
  assert.equal((await sibling.request(open("crm"))).kind, "workflow-browser-response");
  const hung = Promise.withResolvers<void>();
  host.control.closeConnection = () => hung.promise;
  worker.kill();
  const first = assert.rejects(worker.release(), BrowserSessionClosureUnprovedError);
  await settleAll();
  host.expire(1_000);
  await first;
  hung.resolve();
  await settleAll();
  await worker.release();
  assert.equal(host.launches[0]?.closed, false);
  await host.server.close();
});

it("keeps the signing source in settlement even after the browser-resident broker is proved closed", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  host.control.lease = fixtureCeremonyLease();
  const opened = await worker.request(open("crm"));
  assert.ok(opened.kind === "workflow-browser-response");
  assert.equal((await worker.request({ type: "acquire-login", attachment: opened.id })).kind, "workflow-browser-done");
  assert.equal((await worker.request({ type: "start-duo", attachment: opened.id, generation: PositiveIntSchema.parse(1) })).kind, "workflow-browser-done");
  const signing = Promise.withResolvers<void>();
  host.duo[0]?.scope.retainSigning?.(signing.promise);
  host.control.stopDuo = () => new Promise(() => undefined);
  worker.kill();
  const first = assert.rejects(worker.release(), BrowserSessionClosureUnprovedError);
  await settleAll();
  host.expire(1_000);
  await first;
  const retry = assert.rejects(worker.release(), hasUnprovedSourceClosure);
  signing.reject(new AuthoritySourceClosureUnprovedError([new Error("unproved signing source")]));
  await retry;
  assert.equal(host.launches[0]?.closed, true);
  assert.equal(host.duo[0]?.scope.signal?.aborted, true);
});

it("retains worker source and native closure failures together during shutdown", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  assert.equal((await worker.request(open("onbase"))).kind, "workflow-browser-response");
  const source = new AuthoritySourceClosureUnprovedError([new Error("source still open")]);
  const native = new Error("native close failed");
  host.control.closeTab = async () => { throw source; };
  host.control.closeBrowser = async () => { throw native; };
  await assert.rejects(host.server.close(), error => error instanceof BrowserSessionClosureUnprovedError
    && hasUnprovedSourceClosure(error) && error.errors.includes(native));
  host.control.closeTab = tab => tab.close();
  host.control.closeBrowser = async () => {};
  await host.server.close();
  assert.equal(host.launches[0]?.closed, true);
});
