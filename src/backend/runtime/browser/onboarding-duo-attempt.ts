import { DuoAssertionRequestSchema } from "../../storage/configuration/duo-signing.js";
import type { Worker } from "playwright";
import { z } from "zod";
import { BrowserDocumentIdSchema, DuoKeyNameSchema } from "../../../models/config/duo-credential-store.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { DraftDuoAttempt, DraftDuoCapability, DraftDuoObservedContext } from "../../profiles/onboarding-duo.js";
import { ProfileOnboardingDuoFailureSchema, type ProfileOnboardingDuoEvent } from "../../../models/profiles/profile.js";
import { ProfileOnboardingDuoProviderError, DuoDiagnosticReportError, reportDuoEvent, workerCall, type ProviderSession,
  type DuoRuntime, closingPollFailure, failureEvent, slowOperation, browserCurrent, sameOwner, keyMayExist, failureKind } from "./onboarding-duo-state.js";
import { selectSetup } from "./onboarding-duo-portal.js";

const IdSchema = z.string().min(1).max(4096);
const ReceiptSchema = z.strictObject({ credentialId: IdSchema, requestId: z.uuid() });
const PendingSchema = z.strictObject({
  credentialId: IdSchema, privateKeyPkcs8: z.string().min(1).max(16384), publicKeySpki: z.string().min(1).max(16384),
  userHandle: z.string().min(1).max(4096).optional(), transport: z.literal("usb"),
  isResidentCredential: z.boolean(), createdAt: z.iso.datetime(),
});
const BrokerRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ id: z.uuid(), kind: z.literal("enrollment-failed"), data: z.strictObject({ requestId: z.uuid(), reason: ProfileOnboardingDuoFailureSchema.shape.causeTag.extract(["aborted", "timed-out", "request-refused"]) }) }),
  z.strictObject({ id: z.uuid(), kind: z.literal("bind"), data: z.strictObject({
    documentId: BrowserDocumentIdSchema, tabId: z.number().int().nonnegative(), origin: z.url(), rpId: z.literal("duosecurity.com"),
  }) }),
  z.strictObject({ id: z.uuid(), kind: z.literal("persist"), data: PendingSchema }),
  z.strictObject({ id: z.uuid(), kind: z.literal("sign"), data: DuoAssertionRequestSchema }),
  z.strictObject({ id: z.uuid(), kind: z.literal("scope-lost"), data: z.strictObject({ requestId: z.uuid() }) }),
  z.strictObject({ id: z.uuid(), kind: z.literal("portal-accepted"), data: ReceiptSchema.extend({ name: DuoKeyNameSchema.optional() }) }),
  ...(["software-created", "exact-request"] as const).map(kind =>
    z.strictObject({ id: z.uuid(), kind: z.literal(kind), data: ReceiptSchema })),
]);
type BrokerRequest = z.infer<typeof BrokerRequestSchema>;

function current(runtime: DuoRuntime, session: ProviderSession): void {
  if (runtime.active !== session || session.revoked || runtime.options.clock.nowMs() >= Date.parse(session.attempt.expiresAt)) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
  if (!runtime.browser || !sameOwner(runtime.browser.owner, session.attempt)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  browserCurrent(runtime, runtime.browser);
  session.capability?.assertCurrent();
}

async function observedCurrent(runtime: DuoRuntime, session: ProviderSession): Promise<void> {
  current(runtime, session);
  if (!session.worker) throw new ProfileOnboardingDuoProviderError("unknown", "scope");
  await workerCall(session.worker, "assertContext");
  current(runtime, session);
}

async function scoped<T>(runtime: DuoRuntime, session: ProviderSession, operation: () => Promise<T>): Promise<T> {
  await observedCurrent(runtime, session);
  const result = await operation();
  await observedCurrent(runtime, session);
  return result;
}

async function dispatch(runtime: DuoRuntime, session: ProviderSession, request: BrokerRequest): Promise<unknown> {
  current(runtime, session);
  if (request.kind === "enrollment-failed") {
    if (session.enrollmentRequestId !== request.data.requestId) throw new ProfileOnboardingDuoProviderError("unknown", "scope");
    if (runtime.browser) reportDuoEvent(runtime.browser.owner, { stage: request.data.reason === "request-refused" ? "refused" : request.data.reason, requestId: request.data.requestId });
    throw new ProfileOnboardingDuoProviderError(failureKind(session), request.data.reason);
  }
  if (request.kind === "scope-lost") throw new ProfileOnboardingDuoProviderError(failureKind(session), "scope");
  if (request.kind === "bind") throw new ProfileOnboardingDuoProviderError("refused", "scope");
  const capability = session.capability;
  if (!capability) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  if (request.kind === "persist") {
    if (session.credentialId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    session.keyRequested = true;
    const result = await scoped(runtime, session, () => capability.persistPending(request.data));
    current(runtime, session);
    session.credentialId = request.data.credentialId;
    return result;
  }
  if (request.kind === "sign") {
    if (request.data.credentialId !== session.credentialId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    return scoped(runtime, session, () => capability.signAssertion(request.data));
  }
  return recordAcceptance(runtime, session, request, capability);
}

async function recordAcceptance(runtime: DuoRuntime, session: ProviderSession, request: Extract<BrokerRequest, { kind: "software-created" | "exact-request" | "portal-accepted" }>, capability: DraftDuoCapability) {
  if (!("credentialId" in request.data)) throw new ProfileOnboardingDuoProviderError("unknown", "provider");
  const { credentialId, requestId } = request.data;
  if (request.kind === "software-created") {
    if (session.requestId || credentialId !== session.credentialId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    await scoped(runtime, session, () => capability.recordCeremony({ credentialId, requestId }));
    current(runtime, session);
    session.credentialId = credentialId; session.requestId = requestId;
    return { observed: true };
  }
  if (credentialId !== session.credentialId || !session.requestId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  if (request.kind === "portal-accepted" && requestId !== session.requestId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  const enrollmentRequestId = session.requestId;
  await scoped(runtime, session, async () => {
    await capability.recordPortalAcceptance({ credentialId, requestId: enrollmentRequestId,
      acceptance: request.kind === "portal-accepted" ? "portal-accepted" : "exact-credential-request",
      ...(request.kind === "portal-accepted" && request.data.name !== undefined ? { name: request.data.name } : {}) });
    session.accepted = true;
  });
  current(runtime, session);
  await selectSetup(runtime, session);
  return { observed: true };
}

function reportDiagnostic(runtime: DuoRuntime, session: ProviderSession, error: unknown,
  { operation, durationMs, failure }: Pick<ProfileOnboardingDuoEvent, "operation" | "durationMs"> & { failure: ProfileOnboardingDuoProviderError }) {
  if (runtime.browser && !(error instanceof DuoDiagnosticReportError)
    && !(error instanceof ProfileOnboardingDuoProviderError && error.cause instanceof DuoDiagnosticReportError)) {
    try { reportDuoEvent(runtime.browser.owner, failureEvent(error, operation, durationMs)); }
    catch (reportError) { session.failure = new ProfileOnboardingDuoProviderError(session.failure?.kind ?? failure.kind,
      session.failure?.reason ?? failure.reason, new AggregateError([session.failure, reportError])); }
  }
}

export function reportFailure(runtime: DuoRuntime, session: ProviderSession, error: unknown, { operation, durationMs }: Pick<ProfileOnboardingDuoEvent, "operation" | "durationMs"> = {}): Promise<void> {
  if (session.reporting) return session.reporting;
  if (session.accepted) { session.revoked = true; clearTimeout(session.expiry); return Promise.resolve(); }
  session.revoked = true;
  clearTimeout(session.expiry);
  const failure = error instanceof ProfileOnboardingDuoProviderError
    ? keyMayExist(session) && error.kind !== "unknown" ? new ProfileOnboardingDuoProviderError("unknown", error.reason, error) : error
    : new ProfileOnboardingDuoProviderError(failureKind(session), "provider", error);
  session.failure = failure;
  session.reporting = (async () => {
    try {
      if (session.capability && failure.kind === "unknown") await session.capability.retainUnknown({ kind: failure.kind, causeTag: failure.reason });

      if (!(failure.reason === "browser-lifetime" && session.capability && session.requestId)) {
        await session.reportFailure(failure);
      }
    } catch (retentionError) {
      session.retentionFailed = true;
      session.failure = new ProfileOnboardingDuoProviderError("unknown", "provider", new AggregateError([error, retentionError]));
    }
    try { await selectSetup(runtime, session); }
    catch (selectionError) { session.failure = new ProfileOnboardingDuoProviderError(session.failure?.kind ?? failure.kind, session.failure?.reason ?? failure.reason,
      new AggregateError([session.failure ?? failure, selectionError], "onboarding-setup-selection-failed")); }
    reportDiagnostic(runtime, session, error, { operation, durationMs, failure });
  })();
  return session.reporting;
}

export function retainPollFailure(session: ProviderSession, error: ProfileOnboardingDuoProviderError): void {
  session.pollFailures.add(error);
  if (session.failure !== error) session.failure = new ProfileOnboardingDuoProviderError(
    session.failure?.kind ?? "unknown", session.failure?.reason ?? "browser-lifetime",
    session.failure === undefined ? error : new AggregateError([session.failure, ...session.pollFailures]));
}

type Settlement = { expired: boolean; stopFailure?: ProfileOnboardingDuoProviderError };

async function settleStartup(session: ProviderSession, settlement: Settlement) {
  await Promise.allSettled([session.startup]);
  clearTimeout(session.expiry);
  if (settlement.expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
  await session.reporting;
  if (session.retentionFailed) throw session.failure ?? new ProfileOnboardingDuoProviderError("unknown", "provider");
  if (session.capability && keyMayExist(session) && !session.accepted) await session.capability.retainUnknown({ kind: "unknown", causeTag: "browser-lifetime" });
  if (settlement.expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
}

async function settleAttempt(runtime: DuoRuntime, session: ProviderSession, settlement: Settlement) {
  await settleStartup(session, settlement);
  if (!session.worker) throw new ProfileOnboardingDuoProviderError("unknown", "worker");
  if (!runtime.browser?.contextClosed) {
    try { await workerCall(session.worker, "stop"); }
    catch (error) { settlement.stopFailure = new ProfileOnboardingDuoProviderError("unknown", "worker", error); }
  }
  await session.pump;
  await session.reporting;
  if (session.retentionFailed) throw session.failure ?? new ProfileOnboardingDuoProviderError("unknown", "provider");
  if (settlement.expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
  const { stopFailure } = settlement;
  if (stopFailure !== undefined) { session.stopFailureAfterSettlement = stopFailure; throw stopFailure; }
  if (runtime.active === session) runtime.active = undefined;
}

export async function close(runtime: DuoRuntime, session: ProviderSession): Promise<Readonly<{ state: "closed" | "uncertain" }>> {
  if (session.close) return session.close;
  session.revoked = true; clearTimeout(session.expiry);
  session.close = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settlement: Settlement = { expired: false };
    try {
      await Promise.race([settleAttempt(runtime, session, settlement), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => {
        settlement.expired = true;
        reject(new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime"));
      }, runtime.options.closeProofMs); })]);
      return { state: "closed" as const };
    } catch (error) {
      const causes = [...new Set([session.failure, ...session.pollFailures, settlement.stopFailure, error].filter(value => value !== undefined))];
      session.failure = new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime", causes.length === 1
        ? causes[0] : new AggregateError(causes, "onboarding attempt closure unproved"));
      return { state: "uncertain" as const };
    } finally { clearTimeout(timer); }
  })();
  return session.close;
}

type Bind = (context: DraftDuoObservedContext) => Promise<DraftDuoCapability>;

function assertDuoOrigin(origin: string) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.origin !== origin || !(url.hostname === "duosecurity.com" || url.hostname.endsWith(".duosecurity.com"))) throw new ProfileOnboardingDuoProviderError("refused", "scope");
}

async function bindAttempt(runtime: DuoRuntime, session: ProviderSession, request: Extract<BrokerRequest, { kind: "bind" }>, bindObservedContext: Bind) {
  const { attempt } = session;
  current(runtime, session);
  if (session.capability) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  assertDuoOrigin(request.data.origin);
  await observedCurrent(runtime, session);
  const capability = await bindObservedContext({ contextId: request.data.documentId, tabId: request.data.tabId,
    origin: request.data.origin, rpId: request.data.rpId });
  if (canonicalJsonStringify(capability.attempt) !== canonicalJsonStringify(attempt)
    || capability.scope.contextId !== request.data.documentId || capability.scope.tabId !== request.data.tabId
    || capability.scope.accountId !== attempt.accountId || capability.scope.origin !== request.data.origin
    || capability.scope.rpId !== request.data.rpId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  capability.assertCurrent();
  session.capability = capability;
  await observedCurrent(runtime, session);
  return { accountId: attempt.accountId };
}

async function pumpAttempt(runtime: DuoRuntime, session: ProviderSession, worker: Worker, bindObservedContext: Bind) {
  while (!session.revoked) {
    const raw = await workerCall(worker, "next");
    if (raw === null && session.revoked) return;
    const request = BrokerRequestSchema.parse(raw);
    const started = runtime.options.clock.monotonicMs();
    let operationFailure: unknown;
    try {
      if (request.kind === "bind" && runtime.browser) reportDuoEvent(runtime.browser.owner, { stage: "backend-received", ...(session.enrollmentRequestId ? { requestId: session.enrollmentRequestId } : {}) });
      const result = request.kind === "bind" ? await bindAttempt(runtime, session, request, bindObservedContext) : await dispatch(runtime, session, request);
      await observedCurrent(runtime, session);
      await workerCall(worker, "reply", [request.id, { ok: true, value: result }]);
    } catch (error) {
      operationFailure = error;
      await reportFailure(runtime, session, error, { operation: "broker-request", durationMs: Math.max(0, runtime.options.clock.monotonicMs() - started) });
      try { await workerCall(worker, "reply", [request.id, { ok: false }]); }
      finally { queueMicrotask(() => { void close(runtime, session); }); }
      return;
    } finally { if (runtime.browser) slowOperation({ owner: runtime.browser.owner, clock: runtime.options.clock }, "broker-request", started, operationFailure); }
  }
}

async function installAttempt(runtime: DuoRuntime, session: ProviderSession, bindObservedContext: Bind) {
  const { attempt } = session;
  if (!session.worker) throw new ProfileOnboardingDuoProviderError("unavailable", "worker");
  const setupStarted = runtime.options.clock.monotonicMs();
  let setupFailure: unknown;
  try { await workerCall(session.worker, "install", [{ method: attempt.method, nowMs: runtime.options.clock.nowMs() }]); }
  catch (error) { setupFailure = error; throw error; }
  finally { if (runtime.browser) slowOperation({ owner: runtime.browser.owner, clock: runtime.options.clock }, "attempt-setup", setupStarted, setupFailure); }
  const worker = session.worker;
  session.pump = pumpAttempt(runtime, session, worker, bindObservedContext).catch(async error => {
    if (error instanceof DuoDiagnosticReportError && session.failure) {
      session.failure = new ProfileOnboardingDuoProviderError(session.failure.kind, session.failure.reason, new AggregateError([session.failure, error]));
    }
    const pollFailure = error instanceof ProfileOnboardingDuoProviderError && error.reason === "browser-lifetime";
    if (closingPollFailure(runtime, error, session.context, session.worker) || session.revoked && !pollFailure) return;
    await reportFailure(runtime, session, error);
    if (pollFailure) retainPollFailure(session, error);
    queueMicrotask(() => { void close(runtime, session); });
  });
  session.expiry = setTimeout(() => {
    void reportFailure(runtime, session, new ProfileOnboardingDuoProviderError(failureKind(session), "timed-out")).then(() => close(runtime, session));
  }, Math.max(1, Date.parse(attempt.expiresAt) - runtime.options.clock.nowMs()));
}

export async function startAttempt(runtime: DuoRuntime, attempt: DraftDuoAttempt,
  bindObservedContext: (context: DraftDuoObservedContext) => Promise<DraftDuoCapability>, onFailure: (error: Error) => Promise<void>): Promise<void> {
  if (runtime.active) {
    if (canonicalJsonStringify(runtime.active.attempt) !== canonicalJsonStringify(attempt) || runtime.active.revoked) throw new ProfileOnboardingDuoProviderError("refused", "busy");
    return runtime.active.startup;
  }
  if (!(Date.parse(attempt.expiresAt) > runtime.options.clock.nowMs()) || !runtime.browser || !sameOwner(runtime.browser.owner, attempt)) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
  browserCurrent(runtime, runtime.browser);
  await runtime.browser.startup;
  browserCurrent(runtime, runtime.browser);
  const session: ProviderSession = { attempt, profileDirectory: runtime.browser.profileDirectory,
    context: runtime.browser.context, worker: runtime.browser.worker,
    reportFailure: onFailure, pollFailures: new Set(), accepted: false, revoked: false };
  runtime.active = session;
  session.startup = installAttempt(runtime, session, bindObservedContext);
  try { await session.startup; }
  catch (error) {
    await reportFailure(runtime, session, error instanceof ProfileOnboardingDuoProviderError ? error
      : new ProfileOnboardingDuoProviderError("unavailable", "worker", error));
    await close(runtime, session);
    throw session.failure ?? new ProfileOnboardingDuoProviderError("unknown", "provider", error);
  }
}

export async function cancelAttempt(runtime: DuoRuntime, attempt: DraftDuoAttempt): Promise<Readonly<{ state: "closed" | "uncertain" }>> {
  if (!runtime.active) return { state: "closed" };
  if (canonicalJsonStringify(runtime.active.attempt) !== canonicalJsonStringify(attempt)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  const session = runtime.active;
  const result = await close(runtime, session);
  if (result.state === "uncertain" && session.failure) throw session.failure;
  return result;
}
