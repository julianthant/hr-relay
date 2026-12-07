import { randomUUID } from "node:crypto";
import { hasUnprovedSourceClosure } from "../../storage/source-closure.js";
import type { BrowserContext, Page } from "playwright";
import { z } from "zod";
import type { Config } from "../../../models/config/schema.js";
import { DuoWorkflowRequestSchema, type DuoSigningSource } from "../../storage/configuration/duo-signing.js";
import { duoAccountMatches } from "../../profiles/profile-onboarding.js";

const RequestSchema = z.strictObject({ id: z.uuid(), request: DuoWorkflowRequestSchema });
const TabIds = z.tuple([z.number().int().nonnegative()]);

const ownedWorker = (url: string): boolean => /^chrome-extension:\/\/[a-p]{32}\/src\/workflow-background\.js$/u.test(url);
async function workflowWorker(context: BrowserContext, config: Config) {
  const workers = context.serviceWorkers().filter(worker => ownedWorker(worker.url()));
  if (workers.length > 1) throw new Error("duo-worker-ambiguous");
  return workers[0] ?? await context.waitForEvent("serviceworker", { predicate: value => ownedWorker(value.url()), timeout: config.timeouts.navigationMs });
}

/** Names a fresh tab by a one-time title so the extension reports its native tab id; Duo ceremonies bind to that id. */
export async function workflowExtensionTabId(context: BrowserContext, page: Page, config: Config): Promise<number> {
  const worker = await workflowWorker(context, config);
  // A new tab's initial about:blank can leave page.evaluate waiting forever for its main-world context; a committed navigation provides one.
  await page.goto("about:blank", { timeout: config.timeouts.navigationMs });
  const marker = `relay-tab-${randomUUID()}`;
  await page.evaluate(title => { document.title = title; }, marker);
  try {
    // Runs in the extension worker: the tab whose title matches, from a query or the next title update.
    const ids: unknown = await worker.evaluate(async ({ title, deadlineMs }) => {
      const api: unknown = Reflect.get(globalThis, "chrome");
      const tabs: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "tabs") : undefined;
      if (typeof tabs !== "object" || tabs === null) throw new Error("duo-worker-unavailable");
      const query: unknown = Reflect.get(tabs, "query"), updated: unknown = Reflect.get(tabs, "onUpdated");
      if (typeof query !== "function" || typeof updated !== "object" || updated === null) throw new Error("duo-worker-unavailable");
      const add: unknown = Reflect.get(updated, "addListener"), remove: unknown = Reflect.get(updated, "removeListener");
      if (typeof add !== "function" || typeof remove !== "function") throw new Error("duo-worker-unavailable");
      return await new Promise<unknown[]>(resolve => {
        // Object methods: tsx wraps a named inner function in a __name helper the worker realm lacks.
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

/** A ceremony's authority: who owns it, when it may sign, and when its installation must stop waiting. */
export type DuoCeremonyScope = Readonly<{
  assertOwner(): void;
  assertSigningScope(): void;
  /** Settles once the tab's Duo landing is proved; until then the broker keeps every request queued and nothing is signed. */
  admitted?: Promise<void>;
  /** Aborting abandons an installation that has not answered and revokes whatever part of it took effect. */
  signal?: AbortSignal;
}>;

export async function provisionWorkflowDuo(input: DuoCeremonyScope & Readonly<{
  context: BrowserContext; config: Config; source: DuoSigningSource; accountName: string;
  /** The native tab a shared-browser ceremony is confined to. */
  tabId?: number;
}>): Promise<Readonly<{ assertCurrent(): void; stop(): Promise<void> }>> {
  const { context, config, source } = input;
  let stopped = false;
  let failure: Error | undefined, brokerStop: Error | undefined;
  const current = (): void => {
    input.assertOwner(); source.assertCurrent();
    if (brokerStop !== undefined) throw brokerStop;
    if (failure !== undefined) throw failure;
    if (stopped) throw new Error("duo-session-revoked");
  };
  const signingCurrent = (): void => { current(); input.assertSigningScope(); };
  current();
  const worker = await workflowWorker(context, config);
  current();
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
    // A broker that still answers refused the stop; one that cannot answer lost its in-memory ceremony with its worker or Chromium.
    if (await worker.evaluate(() => true).then(() => true, () => false)) { stopping = undefined; throw error; }
  });
  const halted = Promise.withResolvers<void>();
  let answered = false;
  try {
    await abortable(call("install", input.tabId === undefined ? [] : [input.tabId]), input.signal);
    answered = true;
    current();
  } catch (error) {
    // The broker revokes an installation it refuses. One that was abandoned unanswered, or whose owner left right after it,
    // may have taken effect, so it is revoked here: nothing stays installed without a stop handle.
    if (!answered && input.signal?.aborted !== true) throw error;
    try { await stopWorker(); }
    catch (stopError) { throw new AggregateError([error, stopError], "duo-broker-stop-unproved", { cause: stopError }); }
    throw error;
  }
  const pump = (async () => {
    await Promise.race([input.admitted, halted.promise]);
    while (!stopped) {
      current();
      const raw = await call("next");
      if (stopped && raw === null) return;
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
      // The security key is the only Duo method: a request no stored key matches is refused, never handed to native WebAuthn.
      let value: unknown = { ok: false };
      if (credential !== undefined) {
        const assertion = await source.sign({ requestId: request.requestId, origin: request.origin, rpId: request.rpId,
          challenge: request.challenge, credentialId: credential.credentialId });
        signingCurrent();
        value = { ok: true, credentialId: assertion.credentialId, authenticatorData: assertion.authenticatorData,
          clientDataJSON: assertion.clientDataJSON, signature: assertion.signature, userHandle: assertion.userHandle, transport: assertion.transport };
      }
      signingCurrent();
      await call("assertContext", [id]); signingCurrent();
      await call("reply", [id, { ok: true, value }]); signingCurrent();
    }
  })().catch(async error => {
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
