import assert from "node:assert/strict";
import type { BrowserContext, Page } from "playwright";
import { resolveConfigWithProvenance } from "../../../src/backend/app/config/resolve.js";
import { createParentLoginMutex } from "../../../src/backend/runtime/browser/parent-login-mutex.js";
import type { createSharedCdpPipe } from "../../../src/backend/runtime/browser/shared-cdp-pipe.js";
import { connectWorkflowBrowserChild, serveWorkflowBrowser } from "../../../src/backend/runtime/browser/workflow-browser-server.js";
import { createTimeoutDeadlineScheduler } from "../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { createIpcRouter } from "../../../src/backend/runtime/workers/worker-ipc-router.js";
import { reconcileExitEffects } from "../../../src/backend/runtime/workers/worker-pool-settlement.js";
import { hostConfigFacts } from "../../../src/models/config/host-display.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { type ownJobs, workerReply } from "./windows-job-request.js";

export function browserPeers(context: BrowserContext, pipe: ReturnType<typeof createSharedCdpPipe>, root: string, jobs: ReturnType<typeof ownJobs>) {
  const config = resolveConfigWithProvenance({}, hostConfigFacts({}), systemClock).config;
  const targets: string[] = [];
  const pages: Page[] = [];
  const server = serveWorkflowBrowser<Page>({
    admission: { assertProfileRuntime() {} }, acquireLogin: createParentLoginMutex(), config, clock: systemClock,
    scheduler: createTimeoutDeadlineScheduler(systemClock), leases: { get: () => undefined },
    duo: { identity: () => FingerprintSchema.parse("a".repeat(64)) }, authorize: () => ({ config, identity: "synthetic" }),
    onFault(error) { throw error; },
    chrome: {
      profileDirectory: () => root, signIn: () => "synthetic",
      async launch() {
        return {
          async openTab(capture) {
            const tab = await context.newPage();
            capture(tab);
            pages.push(tab);
            return tab;
          },
          async clearDuoState() {},
          async close() { await context.close(); },
          onDisconnect(callback) { context.on("close", callback); },
        };
      },
      async attach(tab, input) {
        const session = await context.newCDPSession(tab);
        const { targetInfo } = await session.send("Target.getTargetInfo").finally(() => session.detach());
        targets.push(targetInfo.targetId);
        return { ...await pipe.attach({ ...input, targetId: targetInfo.targetId, cookieHost: () => "" }), revision: 1 };
      },
      async startDuo() { throw new Error("unexpected Duo"); },
      async discard() { throw new Error("unexpected discard"); },
      async closeTab(tab) { await tab.close(); },
    },
  });
  jobs.add(server.close);
  return { pages, targets, server };
}

export async function peer(host: ReturnType<typeof browserPeers>, worker: ReturnType<ReturnType<typeof ownJobs>["start"]>, workerId: string) {
  const { child } = worker;
  assert.equal(await workerReply(child), "ready");
  const fail = (error: unknown) => { throw error; };
  const router = createIpcRouter(child, fail);
  const release = connectWorkflowBrowserChild(host.server, child, workerId, { router, fail });
  const released = Promise.withResolvers<void>();
  child.once("exit", () => {
    router.close();
    void reconcileExitEffects(release(), undefined, worker.reconcileExit).then(released.resolve, released.reject);
  });
  let response = Promise.withResolvers<unknown>();
  router.register("fixture-answer", message => response.resolve(Reflect.get(message, "value")));
  async function ask(command: string) {
    response = Promise.withResolvers<unknown>();
    child.send(command);
    return await response.promise;
  }
  assert.equal(await ask("open"), "opened");
  const target = host.targets.at(-1);
  assert.ok(target);
  async function use() { assert.equal(await ask("read"), target); }
  await use();
  return { child, use, released: released.promise };
}
