import { lstatSync } from "node:fs";
import type { DraftDuoBrowserOwner } from "../../profiles/onboarding-duo.js";
import type { ProfileOnboardingDuoEvent } from "../../../models/profiles/profile.js";
import { ProfileOnboardingDuoProviderError, DuoDiagnosticReportError, reportDuoEvent, workerCall, type OwnedBrowser, type DuoRuntime, failureEvent, closedWindow, sameOwner, keyMayExist } from "./onboarding-duo-state.js";
import { close } from "./onboarding-duo-attempt.js";

type Drain = {
  expired: boolean;
  operation: NonNullable<ProfileOnboardingDuoEvent["operation"]>;
  workerStopFailure?: unknown;
  attemptFailure?: ProfileOnboardingDuoProviderError;
};

function ownedPages(context: NonNullable<OwnedBrowser["context"]>, session: OwnedBrowser) {
  return [...new Set([...context.pages(), ...(session.setup ? [session.setup] : []), ...(session.portal ? [session.portal] : [])])];
}

async function drainContext(runtime: DuoRuntime, session: OwnedBrowser, progress: Drain) {
  if (!session.context) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
  if (session.worker && !session.contextClosed && progress.attemptFailure === undefined) {
    progress.operation = "close-worker";
    try { await workerCall(session.worker, "browserStop"); }
    catch (error) { progress.workerStopFailure = progress.workerStopFailure === undefined ? error : new AggregateError([progress.workerStopFailure, error]); }
  }
  const pages = ownedPages(session.context, session);
  progress.operation = "close-pages";
  for (const page of pages) if (!page.isClosed()) await page.close({ runBeforeUnload: false });
  progress.operation = "close-context";
  if (session.process) await session.process.stop(runtime.options.closeProofMs, true);
  await session.context.close();
  if (!session.contextClosed || session.context.pages().length || pages.some(page => !page.isClosed())) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
}

async function drainAttempt(runtime: DuoRuntime, session: OwnedBrowser, progress: Drain) {
  const attempt = runtime.active;
  if (attempt) {
    if (!sameOwner(session.owner, attempt.attempt) || attempt.profileDirectory !== session.profileDirectory
      || attempt.context !== session.context || attempt.worker !== session.worker) throw new ProfileOnboardingDuoProviderError("unknown", "scope");

    if ((await close(runtime, attempt)).state !== "closed") {
      if (attempt.stopFailureAfterSettlement === undefined) progress.attemptFailure = attempt.failure ?? new ProfileOnboardingDuoProviderError("unknown", "provider");
      else progress.workerStopFailure = attempt.stopFailureAfterSettlement;
    }
  }
  return attempt;
}

async function drainBrowser(runtime: DuoRuntime, session: OwnedBrowser, progress: Drain) {
  const attempt = await drainAttempt(runtime, session, progress);
  progress.operation = "close-launch";
  await session.launching;
  session.launch.closing();
  if (session.launchStarted) await drainContext(runtime, session, progress);
  if (progress.attemptFailure !== undefined) throw progress.attemptFailure;
  progress.operation = "close-callbacks";
  await Promise.allSettled([session.startup, session.setupOpening, session.portalOpening]);
  progress.operation = "close-pump";
  await session.pump;
  if (progress.expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
  if (runtime.browser !== session || runtime.active !== undefined && runtime.active !== attempt) throw new ProfileOnboardingDuoProviderError("unknown", "scope");
  session.launch.closed();
  progress.operation = "close-native-proof";
  await runtime.options.browserRoots.withUnused(session.profileDirectory, runtime.probeOptions, async ({ remove }) => {
    if (progress.expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
    remove();
  }, session.rootInput);
  session.profileRemovalProved = true;
  if (progress.expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
  if (runtime.active === attempt) runtime.active = undefined;
  if (runtime.browser === session) runtime.browser = undefined;
  closedWindow(runtime);
}

export async function closeBrowser(runtime: DuoRuntime, session: OwnedBrowser): Promise<Readonly<{ state: "closed" | "uncertain" }>> {
  if (session.close) return session.close;
  session.revoked = true;
  session.close = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const progress: Drain = { expired: false, operation: "close-attempt" };
    const started = runtime.options.clock.monotonicMs();
    try {
      session.draining = drainBrowser(runtime, session, progress);
      await Promise.race([session.draining, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => {
        progress.expired = true;
        reject(new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime"));
      }, runtime.options.closeProofMs * 2); })]);
      return { state: "closed" as const };
    } catch (error) {
      let closureFailure = error;
      try { reportDuoEvent(session.owner, failureEvent(error, progress.operation, Math.max(0, runtime.options.clock.monotonicMs() - started))); }
      catch (diagnostic) { closureFailure = new DuoDiagnosticReportError(diagnostic, error); }
      try { session.launch.uncertain(closureFailure); } catch (failure) { closureFailure = failure; }
      runtime.windowState = { state: "failed", generation: runtime.windowState.generation, code: progress.operation === "close-native-proof" ? "DUO_SETUP_FILES_BUSY" : "DUO_SETUP_STOP_FAILED" };
      const failures = [...new Set([progress.attemptFailure, progress.workerStopFailure, closureFailure].filter(failure => failure !== undefined))];
      session.closureFailure = failures.length === 1 ? failures[0] : new AggregateError(failures, "onboarding browser closure unproved"); return { state: "uncertain" as const }; }
    finally { clearTimeout(timer); }
  })();
  return session.close;
}

async function removePrevious(runtime: DuoRuntime, previous: OwnedBrowser, check: () => void) {
  check();
  if (previous.profileRemovalProved) {
    if (lstatSync(previous.profileDirectory, { throwIfNoEntry: false }) !== undefined) throw new Error("DUO_SETUP_FILES_BUSY");
  } else {
    await runtime.options.browserRoots.withUnused(previous.profileDirectory, runtime.probeOptions, async ({ remove }) => { check(); remove(); }, previous.rootInput);
    previous.profileRemovalProved = true;
  }
  check();
}

async function stopPrevious(runtime: DuoRuntime, previous: OwnedBrowser, owner: DraftDuoBrowserOwner, check: () => void) {
  if (!previous.process) throw new Error("DUO_SETUP_STOP_FAILED");
  await previous.process.stop(runtime.options.closeProofMs);
  check();
  await Promise.allSettled([previous.launching, previous.draining, previous.startup, previous.setupOpening, previous.portalOpening, previous.pump]); check();
  const attempt = runtime.active;
  if (attempt) {
    if (!sameOwner(owner, attempt.attempt)) throw new Error("DUO_SETUP_STOP_FAILED");
    await Promise.allSettled([attempt.startup, attempt.pump, attempt.reporting]); check();
    if (attempt.retentionFailed) throw attempt.failure ?? new Error("DUO_SETUP_STOP_FAILED");
    if (!attempt.accepted && attempt.capability && keyMayExist(attempt)) await attempt.capability.retainUnknown({ kind: "unknown", causeTag: "browser-lifetime" });
    check(); clearTimeout(attempt.expiry);
  }
  if (previous.context && (!previous.contextClosed || previous.context.pages().some(page => !page.isClosed()))) throw new Error("DUO_SETUP_STOP_FAILED");
  return attempt;
}

async function recoverPrevious(runtime: DuoRuntime, previous: OwnedBrowser, owner: DraftDuoBrowserOwner, generation: number) {
  previous.revoked = true;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let code: "DUO_SETUP_STOP_FAILED" | "DUO_SETUP_FILES_BUSY" = "DUO_SETUP_STOP_FAILED";
  try {
    const check = () => { if (expired || runtime.browser !== previous) throw new Error("DUO_SETUP_STOP_FAILED"); };
    await Promise.race([(async () => {
      const attempt = await stopPrevious(runtime, previous, owner, check);
      code = "DUO_SETUP_FILES_BUSY";
      await previous.launch.recover(runtime.probeOptions, check, () => removePrevious(runtime, previous, check));
      check();
      if (runtime.active === attempt) runtime.active = undefined;
      runtime.browser = undefined;
    })(), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { expired = true; reject(new Error(code)); }, runtime.options.closeProofMs * 2);
    })]);
  } catch (cause) {
    runtime.windowState = { state: "failed", generation, code };
    throw new Error(code, { cause });
  } finally { clearTimeout(timer); }
}

export async function recoverBrowser(runtime: DuoRuntime, owner: DraftDuoBrowserOwner, generation: number): Promise<void> {
  if (runtime.stopping !== undefined) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
  if (runtime.reopening) {
    if (runtime.reopeningGeneration !== generation || runtime.reopeningOwner === undefined || !sameOwner(runtime.reopeningOwner, owner)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    return runtime.reopening;
  }
  owner.assertCurrent();
  if (generation !== runtime.windowState.generation || runtime.browser && !sameOwner(runtime.browser.owner, owner)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  runtime.reopeningGeneration = generation;
  runtime.reopeningOwner = owner;
  const previous = runtime.browser;
  runtime.windowState = { state: "reopening", generation };
  runtime.reopening = (async () => {
    if (previous) await recoverPrevious(runtime, previous, owner, generation);
    owner.assertCurrent();
    runtime.windowState = { state: "closed", generation };
  })();
  try { await runtime.reopening; }
  finally {
    runtime.reopening = undefined;
    runtime.reopeningGeneration = undefined;
    runtime.reopeningOwner = undefined;
  }
}
