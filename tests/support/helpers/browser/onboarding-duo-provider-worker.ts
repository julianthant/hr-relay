import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Worker } from "playwright";
import type { TestClock } from "../../../../src/rules/time/clock.js";

function requestLoop() {
  const requests: unknown[] = [];
  let waiter: PromiseWithResolvers<unknown> | undefined;
  let reject: ((error: Error) => void) | undefined;
  return {
    next() {
      if (requests.length) return requests.shift();
      waiter = Promise.withResolvers();
      reject = waiter.reject;
      return waiter.promise;
    },
    send(request: unknown) {
      if (waiter) waiter.resolve(request);
      else requests.push(request);
      waiter = undefined;
    },
    stop() { waiter?.resolve(null); waiter = undefined; },
    reject(error: Error) { assert.ok(reject); reject(error); },
  };
}

function activeLoop(clock: TestClock, next: ReturnType<typeof requestLoop>) {
  let blockedStop = false, blockedPump = false, lostActiveStopAck = false, failInstall = false;
  let releaseStop: (() => void) | undefined;
  let startup: { hold: PromiseWithResolvers<void>; entered: PromiseWithResolvers<void> } | undefined;
  let installFailure: Error | undefined, installDurationMs = 0;
  return {
    refuseInstall(error: Error, durationMs: number) { installFailure = error; installDurationMs = durationMs; },
    failInstall() { failInstall = true; },
    beginInstall() {
      clock.advanceMonotonic(installDurationMs);
      if (installFailure) throw installFailure;
      startup?.entered.resolve();
      return startup?.hold.promise;
    },
    finishInstall() {
      if (failInstall) throw new Error("synthetic arm initialization failed");
    },
    holdStop() {
      return blockedStop ? new Promise<void>(resolve => { releaseStop = resolve; }) : undefined;
    },
    finishStop() {
      if (!blockedPump) next.stop();
      if (lostActiveStopAck) throw new Error("synthetic active worker already closed");
    },
    close() { if (!blockedPump) next.stop(); },
    blockStop() { blockedStop = true; },
    releaseStop() { releaseStop?.(); },
    loseActiveStopAck() { lostActiveStopAck = true; },
    blockPump() { blockedPump = true; },
    releasePump() { blockedPump = false; next.stop(); },
    blockStartup() {
      startup = { hold: Promise.withResolvers(), entered: Promise.withResolvers() };
      return startup.entered.promise;
    },
    releaseStartup() { startup?.hold.resolve(); },
  };
}

interface BrowserPages {
  addWorkerPage(url: string): { tabId: number; windowId: number; url: string };
  selectWorkerPage(args: unknown[]): void;
  focusWorkerWindow(): void;
}

function browserLoop(clock: TestClock, pages: BrowserPages, next: ReturnType<typeof requestLoop>) {
  const installArgs: unknown[][] = [];
  let browserSetupFailure: Error | undefined, browserSetupDurationMs = 0, lostStopAck = false;
  return {
    installArgs,
    refuseBrowserSetup(error: Error, durationMs: number) { browserSetupFailure = error; browserSetupDurationMs = durationMs; },
    loseBrowserStopAck() { lostStopAck = true; },
    install(args: unknown[]) {
      installArgs.push(args);
      clock.advanceMonotonic(browserSetupDurationMs);
      if (browserSetupFailure) throw browserSetupFailure;
      return pages.addWorkerPage(`about:blank#relay-target=${String(args[0])}`);
    },
    page: (url: unknown) => pages.addWorkerPage(String(url)),
    select: (args: unknown[]) => pages.selectWorkerPage(args),
    focus: () => pages.focusWorkerWindow(),
    stop() {
      if (lostStopAck) throw new Error("synthetic worker already closed");
      next.stop();
    },
  };
}


function workerControls(clock: TestClock, pages: BrowserPages) {
  const attemptRequests = requestLoop(), browserRequests = requestLoop();
  const active = activeLoop(clock, attemptRequests), browser = browserLoop(clock, pages, browserRequests);
  const replies = new Map<string, (value: unknown) => void>();
  return {
    active, browser, attemptRequests, browserRequests,
    reply: (args: unknown[]) => replies.get(String(args[0]))?.(args[1]),
    send(this: void, kind: string, data: unknown) {
      const id = randomUUID();
      const result = new Promise(resolve => replies.set(id, resolve));
      attemptRequests.send({ id, kind, data });
      return result;
    },
    sendBrowser(this: void, kind: string) {
      const id = randomUUID();
      const result = new Promise(resolve => replies.set(id, resolve));
      browserRequests.send({ id, kind });
      return result;
    },
    close(this: void) { active.close(); browserRequests.stop(); },
    rejectPoll(this: void, method: "next" | "browserNext", error: Error) {
      (method === "next" ? attemptRequests : browserRequests).reject(error);
    },
  };
}

export function fakeOnboardingDuoWorker(clock: TestClock, pages: BrowserPages, documentCurrent: () => boolean) {
  const controls = workerControls(clock, pages);
  const workerCalls: string[] = [];
  const closeListeners: (() => void)[] = [];
  const worker = {
    on(_event: "close", callback: () => void) { closeListeners.push(callback); },
    url: () => "chrome-extension://owned-extension/src/relay-background.js",
    async evaluate(_callback: unknown, { method, args }: { method: string; args: unknown[] }) {
      workerCalls.push(method);
      const { active, attemptRequests, reply } = controls;
      switch (method) {
        case "install":
          await active.beginInstall();
          return active.finishInstall();
        case "assertContext":
          if (!documentCurrent()) throw new Error("synthetic document drift");
          return;
        case "next": return attemptRequests.next();
        case "reply": reply(args); return;
        case "stop": {
          const held = active.holdStop();
          if (held) await held;
          return active.finishStop();
        }
        default: return evaluateBrowser(method, args, controls);
      }
    },
  } as unknown as Worker;
  return { worker, workerCalls, closeWorker(this: void) { for (const listener of closeListeners) listener(); }, ...controls };
}

type WorkerControls = ReturnType<typeof workerControls>;

function evaluateBrowser(method: string, args: unknown[], { browser, browserRequests, reply }: WorkerControls) {
  switch (method) {
    case "browserInstall": return browser.install(args);
    case "browserPage": return browser.page(args[0]);
    case "browserSelect": return browser.select(args);
    case "browserFocus": return browser.focus();
    case "browserNext": return browserRequests.next();
    case "browserStop": return browser.stop();
    case "browserReply": reply(args); return;
    default: throw new Error("unexpected operation");
  }
}
