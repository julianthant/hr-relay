import type { ExclusiveSessionLease } from "../../../models/sessions/exclusive-session-lease.js";
import { createNativeBrowserProbe, BrowserLaunchUncertainError, chromiumProfileInUse, DEFAULT_BROWSER_LAUNCHER as DEFAULT_LAUNCHER, closeContextWithProof, observeContextLifecycle, type ContextLifecycle, type BrowserDeadlineScheduler, type PersistentContextLauncher } from "./native-browser.js";
import { BrowserProfileStillClosingError, BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import type { BrowserRoots, BrowserRootLaunch, BrowserRootLaunchInput } from "../../storage/browser-roots.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import { provisionWorkflowDuo } from "./workflow-duo-provider.js";
import { deleteOwnedExtension, stageFastDuoExtension } from "./fast-duo-extension.js";
import { ProfileCustodyUnavailableError, profileReservations, assertPrivateProfilePath, workerProfileDirectory } from "../../storage/browser-roots.js";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BrowserContext } from "playwright";
import type { BrowserSessionCloseReason, WorkerBrowserResource, WorkerBrowserSessionFactory } from "../../../workflow-kit/session.js";
import { assertDuoCeremonyLeaseToken, type DuoCeremonyLeaseToken } from "../../../workflow-kit/duo-ceremony-lease.js";
import type { RuntimeInstance } from "../../../models/config/instance.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import { BrowserSystemIdSchema, WorkerIdSchema } from "../../../rules/identity/ids.js";
import type { BrowserSystemId, Fingerprint, WorkerId } from "../../../rules/identity/ids.js";
import { requireSecret } from "../../../models/config/secrets.js";
import type { BrowserSystemBinding } from "./system-bindings.js";
import { WORKFLOW_BROWSER_DIRECTORY } from "../../storage/browser-root-contract.js";
import type { WorkflowBrowserClient } from "./workflow-browser-client.js";

import type { BrowserSessionFactoryOptions } from "./browser-session-factory.js";

export class DuoProvisioningError extends Error {
  readonly code = "duo-extension-provisioning-unavailable";
  constructor(options?: ErrorOptions) { super("Duo extension session provisioning could not be verified.", options); this.name = "DuoProvisioningError"; }
}

export type SessionRequest = Parameters<WorkerBrowserSessionFactory["open"]>[0];
export type SessionPlan = {
  input: SessionRequest; workerId: WorkerId; system: BrowserSystemId; instance: RuntimeInstance;
  configFingerprint: Fingerprint; signInFingerprint: Fingerprint; browserMode: BrowserPresentationMode;
  profileDirectory: string; profileRevision: number; resetRequired: boolean;
  binding: BrowserSystemBinding; sessionId: WorkerBrowserResource["sessionId"]; exclusiveLease?: ExclusiveSessionLease;
  assertCurrent: () => void;
  state: { hosted?: Awaited<ReturnType<WorkflowBrowserClient["open"]>>; refusal?: { error: unknown }; signingToken?: DuoCeremonyLeaseToken };
};

export class SessionCustody {
  readonly #options: BrowserSessionFactoryOptions;
  readonly #launcher: PersistentContextLauncher;
  readonly #launches = new Map<string, BrowserRootLaunch>();
  readonly #owned = new Map<string, Readonly<{ context: BrowserContext; lifecycle: ContextLifecycle; duo?: Awaited<ReturnType<typeof provisionWorkflowDuo>> }>>();

  constructor(options: BrowserSessionFactoryOptions) {
    this.#options = options;
    this.#launcher = options.launcher ?? DEFAULT_LAUNCHER;
  }

  async probeProfile(input: Parameters<WorkerBrowserSessionFactory["probeProfile"]>[0]): Promise<void> {
    input.signal.throwIfAborted();
    this.#options.assertCurrent(WorkerIdSchema.parse(input.workerId));
    const { config, clock, scheduler } = this.#options, system = BrowserSystemIdSchema.parse(input.system);
    if (this.#options.host !== undefined) return this.#options.host.probe(join(config.paths.browserProfileRoot, WORKFLOW_BROWSER_DIRECTORY), input.signal);
    const profileDirectory = workerProfileDirectory({ profileRoot: config.paths.browserProfileRoot,
      slotOrdinal: this.#options.slotOrdinal(WorkerIdSchema.parse(input.workerId), system), system });
    assertPrivateProfilePath(config.paths.browserProfileRoot, profileDirectory);
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    try {
      await this.#options.browserRoots.probe(this.#rootInput(WorkerIdSchema.parse(input.workerId), profileDirectory, null), createNativeBrowserProbe({
        launcher: this.#launcher, clock, scheduler, closeProofMs: config.browser.closeProofMs,
        launchTimeoutMs: config.timeouts.sessionAcquireMs, signal: input.signal }));
    } catch (error) {
      if (error instanceof BrowserProfileStillClosingError || error instanceof ProfileCustodyUnavailableError) throw error;
      throw new BrowserSessionClosureUnprovedError([error], `${system} native profile probe closure is unproved`, { cause: error });
    }
    this.#options.assertCurrent(WorkerIdSchema.parse(input.workerId));
  }

  async discard(workerId: WorkerId, directory: string, fingerprint: Fingerprint) {
    await this.#unusedProfile(this.#rootInput(workerId, directory, fingerprint), async unused => { unused.remove(); });
  }

  async launch(plan: SessionPlan) {
    const { input, workerId, system, profileDirectory, signInFingerprint, browserMode, resetRequired, assertCurrent, state } = plan;
    const { host, config } = this.#options;
    const custody: { launch?: BrowserRootLaunch; reserved?: true } = {};
    let context: BrowserContext;
    try {
      input.signal.throwIfAborted(); assertCurrent();
      if (host === undefined) {
        context = await this.#launchProfile({ workerId, system, profileDirectory, signInFingerprint, browserMode,
          acceptDownloads: input.acceptDownloads, resetRequired }, custody, () => { input.signal.throwIfAborted(); assertCurrent(); });
      } else {
        if (input.acceptDownloads) throw new Error("Shared browser attachment cannot accept downloads");
        state.hosted = await host.open({ system, browserMode, profileDirectory, fingerprint: signInFingerprint,
          signal: input.signal, timeoutMs: config.timeouts.sessionAcquireMs, ...(input.extendAcquisition === undefined ? {} : { waiting: input.extendAcquisition }) });
        context = state.hosted.page.context();
      }
    } catch (error) {
      this.#releaseFailedLaunch(plan, custody, error);
      throw error;
    }
    return this.#connection(plan, context);
  }

  #releaseFailedLaunch(plan: SessionPlan, custody: { launch?: BrowserRootLaunch; reserved?: true }, error: unknown) {
    const { profileDirectory, exclusiveLease } = plan;
    const { host } = this.#options;
    if (custody.launch === undefined && !hasUnprovedSourceClosure(error) && !(host !== undefined && error instanceof BrowserSessionClosureUnprovedError)) {
      if (custody.reserved) profileReservations.delete(profileDirectory);
      if (exclusiveLease !== undefined) {
        try { this.#options.browserOwner.database.authority.exclusiveSessionLeases.release(exclusiveLease, this.#options.clock.now().toISOString()); }
        catch (releaseError) { throw new AggregateError([error, releaseError], "exclusive session prelaunch cleanup failed", { cause: releaseError }); }
      }
    }
  }

  #connection(plan: SessionPlan, context: BrowserContext) {
    const { input, system, profileDirectory, state: { hosted } } = plan;
    const lifecycle = observeContextLifecycle(context);
    const closeBrowser = async (reason: BrowserSessionCloseReason) => {
      if (hosted !== undefined) {
        const closeTab = input.exclusive || (reason !== "worker-stop" && reason !== "parked");
        await hosted.close(closeTab);
        return closeTab ? { tabReleased: true, pagesClosed: true } as const : { tabReleased: true } as const;
      }
      await this.#closeWithProof(context, lifecycle, system, reason);
      this.#releaseProfile(profileDirectory);
      return { pagesClosed: true, contextClosed: true } as const;
    };
    return { context, lifecycle, closeBrowser, assertDuo: () => this.#owned.get(profileDirectory)?.duo?.assertCurrent() };
  }

  async provision(plan: SessionPlan, { context, lifecycle }: Awaited<ReturnType<SessionCustody["launch"]>>) {
    const { input, workerId, system, profileDirectory, assertCurrent, state, state: { hosted } } = plan;
    const { config } = this.#options;
    if (hosted === undefined) this.#owned.set(profileDirectory, { context, lifecycle });
    assertCurrent();
    if (hosted === undefined && config.features.duoWebAuthn) {
      const source = this.#options.duo;
      if (source === undefined) throw new DuoProvisioningError();
      const duo = await provisionWorkflowDuo({ context, config, source, accountName: requireSecret("ucpathUserId", this.#options.protectedSecrets),
        assertSigningScope: () => {
          assertCurrent();
          const { signingToken } = state;
          assertDuoCeremonyLeaseToken(signingToken, { system });
          if (signingToken.holder.workerId !== workerId || signingToken.credentialKey !== source.identity()
            || this.#options.clock.nowMs() >= Date.parse(signingToken.expiresAt)) throw new DuoProvisioningError();
        },
        assertOwner: () => { input.signal.throwIfAborted(); assertCurrent();
          if (lifecycle.closed() || this.#owned.get(profileDirectory)?.context !== context)
            throw new DuoProvisioningError(); } }).catch(error => { throw new DuoProvisioningError({ cause: error }); });
      this.#owned.set(profileDirectory, { context, lifecycle, duo });
    }
  }

  #rootInput(workerId: WorkerId, profileDirectory: string, credentialFingerprint: string | null): BrowserRootLaunchInput {
    return { profileId: this.#options.browserOwner.profileId, profileRoot: this.#options.config.paths.browserProfileRoot,
      profileDirectory, credentialFingerprint, owner: { kind: "worker", database: this.#options.browserOwner.database, workerId } };
  }

  async #unusedProfile(owner: BrowserRootLaunchInput, body: Parameters<BrowserRoots["withUnused"]>[2]): Promise<void> {
    const { config, clock, scheduler } = this.#options;
    await this.#options.browserRoots.withUnused(owner.profileDirectory, createNativeBrowserProbe({ launcher: this.#launcher,
      clock, scheduler, closeProofMs: config.browser.closeProofMs, launchTimeoutMs: config.timeouts.sessionAcquireMs,
      signal: new AbortController().signal }), body, owner);
  }

  async #launchProfile(input: Readonly<{ workerId: WorkerId; system: BrowserSystemId; profileDirectory: string;
    signInFingerprint: Fingerprint; browserMode: BrowserPresentationMode; acceptDownloads: boolean; resetRequired: boolean }>,
  custody: { launch?: BrowserRootLaunch; reserved?: true }, assertCurrent: () => void): Promise<BrowserContext> {
    const { config } = this.#options, { profileDirectory, system, browserMode, acceptDownloads } = input;
    const rootOwner = this.#rootInput(input.workerId, profileDirectory, input.signInFingerprint);
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    if (input.resetRequired) await this.#unusedProfile(rootOwner, async unused => { assertCurrent(); unused.remove(); });
    assertCurrent();
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    profileReservations.add(profileDirectory); custody.reserved = true;
    const launch = this.#options.browserRoots.beginLaunch(rootOwner); custody.launch = launch;
    this.#launches.set(profileDirectory, launch);
    const extensionDirectory = join(profileDirectory, "relay-extension");
    try {
      mkdirSync(dirname(profileDirectory), { recursive: true, mode: 0o700 });
      if (config.features.duoWebAuthn) {
        mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
        deleteOwnedExtension(config.paths.browserProfileRoot, extensionDirectory);
        stageFastDuoExtension(config.paths.duoExtensionDir, extensionDirectory, "workflow");
      }
    } catch (error) {
      launch.uncertain(error);
    }
    let context: BrowserContext | undefined;
    try {
      context = await this.#launcher.launch({ profileDirectory, ...(config.features.duoWebAuthn ? {} : { nativeOnly: true }), headless: browserMode === "headless",
        extensionDirectory, acceptDownloads, downloadsPath: config.paths.downloadsDir,
        viewport: browserMode === "headless" ? { width: config.display.screenWidth, height: config.display.screenHeight } : null });
      launch.opened();
      return context;
    } catch (error) {
      if (context === undefined && chromiumProfileInUse(error)) {
        launch.closing(); launch.closed(); this.#launches.delete(profileDirectory); profileReservations.delete(profileDirectory);
        throw new BrowserProfileStillClosingError(error);
      }
      const uncertain = new BrowserLaunchUncertainError([error], `${system} browser launch closure is unproved`, { cause: error });
      const failure = retainAuthoritySourceClosure([uncertain], { directory: { context, profileDirectory, system } });
      try { return launch.uncertain(failure); }
      catch (retained) { throw new BrowserLaunchUncertainError([error, retained], `${system} browser launch closure is unproved`, { cause: error }); }
    }
  }

  #releaseProfile(profileDirectory: string): void {
    const owned = this.#owned.get(profileDirectory);
    if (owned === undefined || !owned.lifecycle.closed() || owned.context.pages().length !== 0) throw new ProfileCustodyUnavailableError();
    const launch = this.#launches.get(profileDirectory);
    if (launch === undefined) throw new ProfileCustodyUnavailableError();
    launch.closed(); this.#launches.delete(profileDirectory);
    this.#owned.delete(profileDirectory);
    profileReservations.delete(profileDirectory);
  }

  async #closeWithProof(
    context: BrowserContext,
    lifecycle: ContextLifecycle,
    system: BrowserSystemId,
    reason: BrowserSessionCloseReason,
  ): Promise<void> {
    const owned = [...this.#owned.entries()].find(([, owned]) => owned.context === context), duo = owned?.[1].duo;
    const launch = owned === undefined ? undefined : this.#launches.get(owned[0]);
    const errors: unknown[] = [];
    try { if (launch === undefined) throw new ProfileCustodyUnavailableError(); launch.closing(); }
    catch (error) { errors.push(error); }
    const deadline = this.#options.clock.monotonicMs() + this.#options.config.browser.closeProofMs;
    let timer: ReturnType<BrowserDeadlineScheduler["schedule"]> | undefined;
    const brokerClose = duo === undefined ? undefined : Promise.race([duo.stop(), new Promise<never>((_resolve, reject) => {
      timer = this.#options.scheduler.schedule(deadline,
        () => reject(new Error("duo-broker-close-unproved")));
    })]);
    if (brokerClose !== undefined) {
      try { await brokerClose; } catch (error) { errors.push(error); }
    }
    timer?.cancel();
    try {
      await closeContextWithProof({ clock: this.#options.clock, scheduler: this.#options.scheduler,
        closeProofMs: Math.max(0, deadline - this.#options.clock.monotonicMs()) }, context, lifecycle, { system, reason });
    } catch (error) { errors.push(error); }
    if (errors.length > 0) {
      const failure = retainAuthoritySourceClosure(errors, { directory: { context, owned, launch } });
      try { if (launch !== undefined) launch.uncertain(failure); }
      catch (retained) { errors.push(retained); }
      throw new BrowserSessionClosureUnprovedError([...errors, failure], `${system} browser session closure is unproved`, { cause: errors[0] });
    }
  }
}
