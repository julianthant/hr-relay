import type { Frame, Page } from "playwright";
import type { BrowserSessionCloseProof, WorkerBrowserResource } from "../../../workflow-kit/session.js";
import { assertDuoCeremonyLeaseToken } from "../../../workflow-kit/duo-ceremony-lease.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import { requireSecret, type ProtectedSecretSource } from "../../../models/config/secrets.js";
import type { AuthenticatedApplicationEvidence } from "../../systems/browser-shared/login-contract.js";
import type { SystemLoginContext } from "../../systems/browser-shared/login-contract.js";
import { attachBrowserDiagnostics } from "./browser-diagnostics.js";
import type { DebugEvent } from "../../../models/events/timeline.js";

import type { BrowserSessionFactoryOptions } from "./browser-session-factory.js";
import { DuoProvisioningError, type SessionPlan, type SessionCustody } from "./session-custody.js";
import { sessionScreenshot } from "./session-screenshot.js";

type Connection = Awaited<ReturnType<SessionCustody["launch"]>>;
type Reset = (plan: SessionPlan, page: Page, signal: AbortSignal, record: (evidence: AuthenticatedApplicationEvidence) => void) => Promise<void>;

interface SsoCredentials {
  readonly userId: string;
  readonly password: string;
}


function readSsoCredentials(source: ProtectedSecretSource): SsoCredentials {
  let record: unknown;
  const captured: ProtectedSecretSource = { read: () => record ??= source.read() };
  return { userId: requireSecret("ucpathUserId", captured),
    get password() { return requireSecret("ucpathPassword", captured); } };
}

function subscribe(plan: SessionPlan, page: Page, options: BrowserSessionFactoryOptions) {
  const { input, assertCurrent, system, state } = plan;
  let pageVersion = 1;
  let mainPageVersion = pageVersion;
  const childNavigations = new WeakMap<Frame, number>();
  const detach = (): void => {
    page.off("framenavigated", navigated);
    page.off("frameattached", frameChanged);
    page.off("framedetached", frameChanged);
  };
  const observeEvent = (): Readonly<{ state: "current" | "revoked" }> => {
    try { assertCurrent(); return { state: "current" }; }
    catch (error) {
      const errors = [error];
      state.refusal = { error };
      try { detach(); } catch (cleanupError) { errors.push(cleanupError); }
      try { diagnostics.dispose(); } catch (cleanupError) { errors.push(cleanupError); }
      if (errors.length > 1) state.refusal = { error: new AggregateError(errors, "Browser event subscription cleanup failed") };
      return { state: "revoked" };
    }
  };
  const navigated = (frame: Frame): void => {
    if (observeEvent().state === "revoked") return;
    pageVersion += 1;
    if (frame === page.mainFrame()) {
      mainPageVersion = pageVersion;
      options.onNavigation?.(frame.url());
    } else {
      childNavigations.set(frame, pageVersion);
    }
  };
  const frameChanged = (): void => { if (observeEvent().state === "current") pageVersion += 1; };
  const diagnostics = attachBrowserDiagnostics(page, options.clock, observeEvent, { system, duoLoadEnabled: options.duoLoadDiagnosticWorkflows?.includes(input.workflowId) });
  page.on("framenavigated", navigated);
  page.on("frameattached", frameChanged);
  page.on("framedetached", frameChanged);
  return { diagnostics, detach, observeEvent, childNavigations, get pageVersion() { return pageVersion; }, get mainPageVersion() { return mainPageVersion; } };
}

function authentication(plan: SessionPlan, connection: Connection, scope: ReturnType<typeof pageScope>): WorkerBrowserResource["authentication"] {
  const { input, system, workerId, instance, assertCurrent, state, binding } = plan;
  const { hosted } = state;
  const { page, config, label, recordEvidence, emit, diagnostics, options: factory } = scope;
  return {
    ...(hosted === undefined ? {} : { acquireLogin: hosted.acquireLogin }),
    authenticate: async (requested: BrowserSystemId, options): Promise<"logged-in" | "already-authenticated"> => {
      assertCurrent();
      if (requested !== system) {
        throw new Error(`${system} browser session cannot authenticate ${requested}`);
      }
      if (options.instance !== undefined && options.instance !== instance) {
        throw new Error(`${system} browser session was opened for instance ${instance} but login requested ${options.instance}`);
      }
      const claimStaleRequestRecovery = input.claimStaleRequestRecovery;
      const acquisitionRemainingMs = input.acquisitionRemainingMs;
      const loginContext: SystemLoginContext = {
        page, assertCurrent, config, instance, label,
        signal: options.signal ?? input.signal,
        credentials: readSsoCredentials(factory.protectedSecrets),
        recordEvidence,
        duoCeremony: input.duoCeremony,
        withDuoSigningScope: async (token, run) => {
          assertCurrent();
          assertDuoCeremonyLeaseToken(token, { system });
          if (state.signingToken !== undefined || token.holder.workerId !== workerId) throw new DuoProvisioningError();
          state.signingToken = token;
          try { const result = await (hosted === undefined || !config.features.duoWebAuthn ? run() : hosted.withDuo(token, run)); assertCurrent(); return result; }
          finally { state.signingToken = undefined; }
        },
        ...(claimStaleRequestRecovery === undefined ? {} : { claimStaleRequestRecovery: () => { assertCurrent(); return claimStaleRequestRecovery.call(input); } }),
        ...(acquisitionRemainingMs === undefined ? {} : { acquisitionRemainingMs: () => { assertCurrent(); return acquisitionRemainingMs.call(input); } }),
      };
      emit("started");
      try {
        connection.assertDuo();
        const result = await diagnostics.authenticate(binding, loginContext);
        assertCurrent();
        connection.assertDuo();
        emit("settled");
        return result;
      } catch (error) { emit("failed", "session-authentication-failed"); throw error; }
    },
  };
}

function pageScope(plan: SessionPlan, page: Page, options: BrowserSessionFactoryOptions) {
  const { system, sessionId, workerId, assertCurrent } = plan;
  const recordEvidence = (evidence: AuthenticatedApplicationEvidence): void => {
    assertCurrent();
    options.onAuthenticationEvidence?.(evidence);
  };
  const events = subscribe(plan, page, options);
  const emit = (phase: DebugEvent["phase"], code?: string): void => {
    if (phase !== "failed") assertCurrent();
    options.onDebug?.(workerId, { phase, correlationId: sessionId, ...(code === undefined ? {} : { code }) });
  };
  const label = `worker ${workerId} ${system} session`;
  return { page, config: options.config, options, label, emit, recordEvidence, events, diagnostics: events.diagnostics };
}

export function createSessionResource(plan: SessionPlan, connection: Connection, page: Page, setup: { options: BrowserSessionFactoryOptions; reset: Reset }) {
  const { input, workerId, system, configFingerprint, signInFingerprint, browserMode, profileDirectory, profileRevision, binding, sessionId, exclusiveLease, assertCurrent, state: { hosted } } = plan;
  const { options, reset } = setup;
  const scope = pageScope(plan, page, options);
  const { recordEvidence, events, diagnostics, emit } = scope;
  const { detach, observeEvent } = events;
  const { closeBrowser } = connection;
  let closeProof: BrowserSessionCloseProof | undefined;
  let browserClosed: Awaited<ReturnType<typeof closeBrowser>> | undefined;
  const resource: WorkerBrowserResource = {
    sessionId,
    system,
    ...(input.instance === undefined ? {} : { instance: input.instance }),
    configFingerprint,
    signInFingerprint,
    browserMode,
    profileDirectory: hosted?.profileDirectory ?? profileDirectory,
    profileRevision: hosted?.revision ?? profileRevision,
    acceptDownloads: input.acceptDownloads,
    exclusive: input.exclusive,
    driver: binding.createDriver(page, options.clock, assertCurrent),
    beginDiagnostics: () => { assertCurrent(); diagnostics.begin(); },
    endDiagnostics: () => diagnostics.end(),
    screenshot: labels => sessionScreenshot({ page, binding, options, workerId, sessionId, events, diagnostics, assertCurrent, recordEvidence }, labels),
    authentication: authentication(plan, connection, scope),
    reset: async (resetInput): Promise<void> => {
      assertCurrent();
      try { await reset(plan, page, resetInput.signal, recordEvidence); }
      catch (error) { emit("failed", "session-reset-failed"); throw error; }
      emit("reset");
    },
    close: async (closeInput): Promise<BrowserSessionCloseProof> => {
      if (closeProof !== undefined) return closeProof;
      detach();
      browserClosed ??= await closeBrowser(closeInput.reason);
      diagnostics.dispose();
      if (exclusiveLease !== undefined) options.browserOwner.database.authority.exclusiveSessionLeases.release(exclusiveLease, options.clock.now().toISOString());
      closeProof = Object.freeze({ sessionId, system, ...browserClosed,
        ...(exclusiveLease === undefined ? {} : { exclusiveLeaseReleased: true }) });
      if (observeEvent().state === "current") emit("released");
      return closeProof;
    },
  };
  return Object.freeze(resource);
}
