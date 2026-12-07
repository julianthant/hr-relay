import assert from "node:assert/strict";
import type { ConnectOverCDPTransport } from "playwright";
import { it } from "vitest";
import { z } from "zod";
import { createSharedCdpPipe } from "../../../../src/backend/runtime/browser/shared-cdp-pipe.js";
import { settleAll } from "../../../support/helpers/backend/workflow-browser-host.js";

const Sent = z.object({ id: z.number(), method: z.string(), params: z.object({ sessionId: z.string() }).partial().optional() });

it("retries a failed CDP revocation without detaching an already detached session again and keeps the attachment closed meanwhile", async () => {
  const sent: z.infer<typeof Sent>[] = [];
  const upstream: ConnectOverCDPTransport = { send: message => { sent.push(Sent.parse(message)); }, close() {} };
  const reply = (index: number, body: object) => { upstream.onmessage?.({ id: sent[index]?.id, ...body }); };
  const pipe = createSharedCdpPipe(upstream);
  const attaching = pipe.attach({ targetId: "tab", cookieHost: () => "leased.example", deliver() {}, disconnected() {} });
  reply(0, { result: { sessionId: "root" } });
  const attachment = await attaching;
  attachment.send({ id: 1, method: "Target.attachToBrowserTarget" });
  await settleAll();
  reply(1, { result: { sessionId: "browser-one" } });
  await settleAll();

  const first = attachment.close();
  await settleAll();
  reply(2, { result: {} });
  await settleAll();
  reply(3, { error: { message: "synthetic detachment failure" } });
  await assert.rejects(first, /detachment was unproved/u);
  assert.throws(() => { attachment.send({ id: 2, method: "Runtime.evaluate" }); }, /attachment closed/u);

  const second = attachment.close();
  await settleAll();
  reply(4, { result: {} });
  assert.equal(await second, "detached");
  const detached = sent.filter(message => message.method === "Target.detachFromTarget").map(message => message.params?.sessionId);
  assert.deepEqual(detached, ["browser-one", "root", "root"]);
});
