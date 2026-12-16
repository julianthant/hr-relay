import { randomUUID } from "node:crypto";
import { hasUnprovedSourceClosure } from "../../storage/source-closure.js";
import type { BrowserContext, Page } from "playwright";
import { z } from "zod";
import type { Config } from "../../../models/config/schema.js";
import { DuoWorkflowRequestSchema, type DuoSigningSource } from "../../storage/configuration/duo-signing.js";
import { duoAccountMatches } from "../../profiles/profile-onboarding.js";
import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";

const RequestSchema = z.strictObject({ id: z.uuid(), request: DuoWorkflowRequestSchema });
const TabIds = z.tuple([z.number().int().nonnegative()]);

const ownedWorker = (url: string): boolean => /^chrome-extension:\/\/[a-p]{32}\/src\/workflow-background\.js$/u.test(url);
async function workflowWorker(context: BrowserContext, config: Config) {
  const workers = context.serviceWorkers().filter(worker => ownedWorker(worker.url()));
  if (workers.length > 1) throw new Error("duo-worker-ambiguous");
  return workers[0] ?? await context.waitForEvent("serviceworker", { predicate: value => ownedWorker(value.url()), timeout: config.timeouts.navigationMs });
}

export async function workflowExtensionTabId(context: BrowserContext, page: Page, config: Config): Promise<number> {
  const worker = await workflowWorker(context, config);
  await page.goto("about:blank", { timeout: config.timeouts.navigationMs });
  const marker = `relay-tab-${randomUUID()}`;
  await page.evaluate(title => { document.title = title; }, marker);
  try {
    const ids: unknown = await worker.evaluate(async ({ title, deadlineMs }) => {
      const api: unknown = Reflect.get(globalThis, "chrome");
      const tabs: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "tabs") : undefined;
      if (typeof tabs !== "object" || tabs === null) throw new Error("duo-worker-unavailable");
      const query: unknown = Reflect.get(tabs, "query"), updated: unknown = Reflect.get(tabs, "onUpdated");
      if (typeof query !== "function" || typeof updated !== "object" || updated === null) throw new Error("duo-worker-unavailable");
      const add: unknown = Reflect.get(updated, "addListener"), remove: unknown = Reflect.get(updated, "removeListener");
      if (typeof add !== "function" || typeof remove !== "function") throw new Error("duo-worker-unavailable");
      return await new Promise<unknown[]>(resolve => {
        const probe = {
          id(tab: unknown): unknown { return typeof tab === "object" && tab !== null ? Reflect.get(tab, "id") : undefined; },
          finish(found: unknown[]): void { clearTimeout(timer); Reflect.apply(remove, updated, [probe.listener]); resolve(found); },
          listener(this: void, _id: unknown, _change: unknown, tab: unknown): void {
            if (typeof tab === "object" && tab !== null && Reflect.get(tab, "title") === title) probe.finish([probe.id(tab)]);
          },
        };
        const timer = setTimeout(() => { probe.finish([]); }, deadlineMs);
        Reflect.apply(add, updated, [probe.listener]);
        void Promise.resolve<unknown>(Reflect.apply(query, tabs, [{ title }])).then(found => {
          if (Array.isArray(found) && found.length > 0) { const list: unknown[] = found; probe.finish(list.map(tab => probe.id(tab))); }
        });
      });
    }, { title: marker, deadlineMs: config.timeouts.navigationMs });
    return TabIds.parse(ids)[0];
  } finally { await page.evaluate(() => { document.title = ""; }); }
}

export type DuoCeremonyScope = Readonly<{
  assertOwner(): void;
  assertSigningScope(): void;
  admitted?: Promise<void>;
  signal?: AbortSignal;
  retainBroker?(stop: () => Promise<void>): void;
  retainSigning?(work: Promise<unknown>): void;
  retainSourceFailure?(error: unknown): void;
}>;

type WorkflowBroker = Readonly<{ stop(): Promise<void> }>;

export function startWorkflowDuoCeremony(assertOwner: () => void, start: (scope: DuoCeremonyScope) => Promise<WorkflowBroker>) {
  const admitted = Promise.withResolvers<void>(), abandon = new AbortController();
  let proved = false, rollback: (() => Promise<void>) | undefined, signing: Promise<void> | undefined, sourceFailure: unknown, stopping: Promise<void> | undefined;
  const assertCurrent = () => { abandon.signal.throwIfAborted(); assertOwner(); };
  const started = start({ assertOwner: assertCurrent, admitted: admitted.promise, signal: abandon.signal,
    assertSigningScope() { assertCurrent(); if (!proved) throw new Error("Shared browser Duo landing is not admitted"); },
    retainBroker(stop) { rollback = stop; },
    retainSigning(work) { signing = work.then(() => undefined, error => { if (hasUnprovedSourceClosure(error)) sourceFailure = error; }); },
    retainSourceFailure(error) { sourceFailure = error; },
  });
  const proveSource = async () => {
    await signing;
    if (hasUnprovedSourceClosure(sourceFailure)) throw sourceFailure;
  };
  return Object.freeze({
    started, proveSource,
    admit() { assertCurrent(); proved = true; admitted.resolve(); },
    revoke() { abandon.abort(); },
    stop() {
      abandon.abort();
      return stopping ??= started.then(broker => broker.stop(), async (error: unknown) => {
        if (hasUnprovedSourceClosure(error)) sourceFailure = error;
        await rollback?.();
      }).then(proveSource).then(undefined, (error: unknown) => { stopping = undefined; throw error; });
    },
  });
}

function brokerCalls(worker: Awaited<ReturnType<typeof workflowWorker>>) {
  const call = (method: "install" | "next" | "assertContext" | "reply" | "stop", args: readonly unknown[] = []) => worker.evaluate(async command => {
    const owner: unknown = Reflect.get(globalThis, "relayWorkflow");
    if (typeof owner !== "object" || owner === null) throw new Error("duo-worker-unavailable");
    const operation: unknown = Reflect.get(owner, command.method);
    if (typeof operation !== "function") throw new Error("duo-worker-unavailable");
    const result: unknown = await Reflect.apply(operation, owner, command.args);
    return result;
  }, { method, args });
  let stopping: Promise<void> | undefined;
  const stopWorker = (): Promise<void> => stopping ??= call("stop").then(() => undefined, async (error: unknown) => {
    if (await worker.evaluate(() => true).then(() => true, () => false)) { stopping = undefined; throw error; }
  });
  return { call, stopWorker };
}

async function pumpRequests(input: Parameters<typeof provisionWorkflowDuo>[0],
  { call, current, signingCurrent, halted, stopped }: {
    call: ReturnType<typeof brokerCalls>["call"]; current: () => void; signingCurrent: () => void; halted: Promise<void>; stopped: () => boolean;
  }) {
  const { source } = input;
  await Promise.race([input.admitted, halted]);
  while (!stopped()) {
    current();
    const raw = await call("next");
    if (stopped() && raw === null) return;
    current();
    const { id, request } = RequestSchema.parse(raw);
    signingCurrent();
    await call("assertContext", [id]); signingCurrent();
    const owner = input.accountName.includes("@") ? input.accountName : `${input.accountName}@ucsd.edu`;
    if (request.accountNames.some(name => !duoAccountMatches(owner, name))
      || request.allowCredentials.length === 0 && request.accountNames.length === 0) throw new Error("duo-account-mismatch");
    const credential = source.credentials().find(credential => credential.rpId === request.rpId
      && (request.allowCredentials.length > 0
        ? request.allowCredentials.some(allowed => Buffer.from(allowed, "base64").equals(Buffer.from(credential.credentialId, "base64url")))
        : credential.isResidentCredential && credential.userHandle !== undefined && credential.userHandle.length > 0));
    let value: unknown = { ok: false };
    if (credential !== undefined) {
      const signing = source.sign({ requestId: request.requestId, origin: request.origin, rpId: request.rpId,
        challenge: request.challenge, credentialId: credential.credentialId });
      input.retainSigning?.(signing);
      const assertion = await signing;
      signingCurrent();
      value = { ok: true, credentialId: assertion.credentialId, authenticatorData: assertion.authenticatorData,
        clientDataJSON: assertion.clientDataJSON, signature: assertion.signature, userHandle: assertion.userHandle, transport: assertion.transport };
    }
    signingCurrent();
    await call("assertContext", [id]); signingCurrent();
    await call("reply", [id, { ok: true, value }]); signingCurrent();
  }
}

async function installBroker(input: Parameters<typeof provisionWorkflowDuo>[0], { call, stopWorker }: ReturnType<typeof brokerCalls>, current: () => void) {
  let answered = false;
  try {
    const installing = call("install", input.tabId === undefined ? [] : [input.tabId]);
    await abortable(installing, input.signal);
    answered = true;
    current();
  } catch (error) {
    if (!answered && input.signal?.aborted !== true) throw error;
    input.retainBroker?.(stopWorker);
    try { await stopWorker(); }
    catch (stopError) { throw new BrowserSessionClosureUnprovedError([error, stopError], "Duo broker stop is unproved"); }
    throw error;
  }
}

export async function provisionWorkflowDuo(input: DuoCeremonyScope & Readonly<{
  context: BrowserContext; config: Config; source: DuoSigningSource; accountName: string;
  tabId?: number;
}>): Promise<Readonly<{ assertCurrent(): void; stop(): Promise<void> }>> {
  const { context, config, source } = input;
  let stopped = false;
  let failure: Error | undefined, brokerStop: Error | undefined;
  const current = (): void => {
    if (stopped) throw new Error("duo-session-revoked");
    input.assertOwner();
    try { source.assertCurrent(); }
    catch (error) {
      if (hasUnprovedSourceClosure(error)) input.retainSourceFailure?.(error);
      throw error;
    }
    if (brokerStop !== undefined) throw brokerStop;
    if (failure !== undefined) throw failure;
  };
  const signingCurrent = (): void => { current(); input.assertSigningScope(); };
  current();
  const worker = await workflowWorker(context, config);
  current();
  const { call, stopWorker } = brokerCalls(worker);
  const halted = Promise.withResolvers<void>();
  await installBroker(input, { call, stopWorker }, current);
  const pump = pumpRequests(input, { call, current, signingCurrent, halted: halted.promise, stopped: () => stopped }).catch(async error => {
    if (hasUnprovedSourceClosure(error)) input.retainSourceFailure?.(error);
    if (!stopped || hasUnprovedSourceClosure(error)) failure = error instanceof Error ? error : new Error("duo-signing-unavailable", { cause: error });
    try { await stopWorker(); }
    catch (stopError) { brokerStop = new AggregateError([error, stopError], "duo-broker-stop-unproved", { cause: stopError }); }
  });
  return Object.freeze({ assertCurrent: current, async stop() {
    stopped = true;
    halted.resolve();
    const outcomes = await Promise.allSettled([stopWorker(), pump]);
    const errors: unknown[] = [];
    for (const result of outcomes) if (result.status === "rejected") { const reason: unknown = result.reason; errors.push(reason); }
    if (hasUnprovedSourceClosure(failure) && !errors.includes(failure)) errors.push(failure);
    if (errors.length > 0) throw new AggregateError(errors, "duo-broker-stop-unproved");
  } });
}

function abortable<Value>(work: Promise<Value>, signal: AbortSignal | undefined): Promise<Value> {
  if (signal === undefined) return work;
  signal.throwIfAborted();
  return new Promise<Value>((resolve, reject) => {
    const abort = () => { reject(new Error("duo-install-cancelled")); };
    signal.addEventListener("abort", abort, { once: true });
    void work.finally(() => { signal.removeEventListener("abort", abort); }).then(resolve, reject);
  });
}
