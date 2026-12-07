import assert from "node:assert/strict";
import { it } from "vitest";
import { BrowserSessionClosureUnprovedError } from "../../../../src/workflow-kit/session.js";
import { fakeHost, open, workerPipe } from "../../../support/helpers/backend/workflow-browser-host.js";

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
