import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import type { Config } from "../../../models/config/schema.js";
import { requireSecret, type ProtectedSecretSource } from "../../../models/config/secrets.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { RuntimeAdmission } from "../../storage/admission/admission.js";
import { WORKFLOW_BROWSER_DIRECTORY, WORKFLOW_UCPATH_BROWSER_DIRECTORY } from "../../storage/browser-root-contract.js";
import {
  assertPrivateProfilePath, captureWorkflowHostDirectory, createBrowserRoots, profileReservations, type BrowserRootLaunch, type BrowserRootLaunchInput,
} from "../../storage/browser-roots.js";
import type { DuoSigningSource } from "../../storage/configuration/duo-signing.js";
import { assertFastDuoReady, browserSignInFingerprint, DuoProvisioningError } from "./browser-session-factory.js";
import { deleteOwnedExtension, stageFastDuoExtension } from "./fast-duo-extension.js";
import {
  ChromiumSpawnRefusedError, closeContextWithProof, createNativeBrowserProbe, DEFAULT_BROWSER_LAUNCHER,
  observeContextLifecycle, type BrowserDeadlineScheduler, type OwnedBrowserProcess,
} from "./native-browser.js";
import { fitNativeWindow } from "./native-viewport.js";
import type { createSharedCdpPipe } from "./shared-cdp-pipe.js";
import { UncertainHostedBrowserLaunch, type BrowserHostProfile } from "./shared-browser-host.js";
import { provisionWorkflowDuo, workflowExtensionTabId, type DuoCeremonyScope } from "./workflow-duo-provider.js";

type CdpPipe = ReturnType<typeof createSharedCdpPipe>;
export const DUO_COOKIE_DOMAIN = /(^|\.)(duosecurity\.com|duo\.ucsd\.edu)$/u;
interface Options {
  readonly admission: RuntimeAdmission;
  readonly config: Config;
  readonly clock: Clock;
  readonly scheduler: BrowserDeadlineScheduler;
  readonly secrets: ProtectedSecretSource;
  readonly duo: DuoSigningSource;
}

class WorkflowChromium {
  readonly #options: Options;
  readonly #tabs = new WeakMap<Page, NativeTab>();

  constructor(options: Options) {
    this.#options = options;
  }

  profileDirectory(profile: BrowserHostProfile): string {
    return join(this.#options.config.paths.browserProfileRoot, profile === "shared"
      ? WORKFLOW_BROWSER_DIRECTORY : WORKFLOW_UCPATH_BROWSER_DIRECTORY);
  }

  #rootInput(profileDirectory: string, credentialFingerprint: string | null): BrowserRootLaunchInput {
    return { profileId: this.#options.admission.profileBinding.profileId, profileRoot: this.#options.config.paths.browserProfileRoot,
      profileDirectory, credentialFingerprint, owner: { kind: "workflow-host" } };
  }

  signIn(config: Config): string {
    return browserSignInFingerprint(config, this.#options.secrets, "ucpath", "prod", this.#options.duo);
  }

  async launch(mode: BrowserPresentationMode, config: Config, profile: BrowserHostProfile) {
    const { admission, duo } = this.#options;
    const profileDirectory = this.profileDirectory(profile);
    const roots = createBrowserRoots(admission);
    admission.assertProfileRuntime();
    assertFastDuoReady(config, duo);
    const fingerprint = this.signIn(config);
    const machineRoot = admission.browserRegistry.captureBrowserRegistryContext().machineRoot;
    const known = roots.inventory().roots.find(row => join(machineRoot, row.directory) === profileDirectory);
    if (known !== undefined && known.credentialFingerprint !== fingerprint) await this.discard(profile);
    if (profileReservations.has(profileDirectory)) throw new Error("Shared browser profile is reserved");
    assertPrivateProfilePath(config.paths.browserProfileRoot, profileDirectory);
    const custody = roots.beginLaunch(this.#rootInput(profileDirectory, fingerprint));
    profileReservations.add(profileDirectory);
    return await openChromium({ ...this.#options, config }, { custody, mode, profileDirectory, tabs: this.#tabs });
  }

  async attach(page: Page, input: Pick<Parameters<CdpPipe["attach"]>[0], "deliver" | "disconnected">) {
    const native = this.#tabs.get(page);
    if (native === undefined || page.isClosed()) throw new Error("Shared browser tab is unavailable");
    const session = await native.context.newCDPSession(page);
    const target = await session.send("Target.getTargetInfo").finally(() => session.detach());
    const connection = await native.pipe.attach({
      targetId: target.targetInfo.targetId, ...input, cookieHost: () => URL.parse(page.url())?.hostname ?? "",
    });
    return { ...connection, revision: native.revision };
  }

  async startDuo(page: Page, config: Config, scope: DuoCeremonyScope) {
    const native = this.#tabs.get(page);
    if (native?.tabId === undefined || !config.features.duoWebAuthn) throw new DuoProvisioningError();
    return await provisionWorkflowDuo({
      config, context: native.context, source: this.#options.duo,
      accountName: requireSecret("ucpathUserId", this.#options.secrets),
      ...scope, tabId: native.tabId,
    });
  }

  async discard(profile: BrowserHostProfile): Promise<void> {
    const profileDirectory = this.profileDirectory(profile);
    if (lstatSync(profileDirectory, { throwIfNoEntry: false }) === undefined) throw new Error("Shared browser profile is absent");
    await createBrowserRoots(this.#options.admission).withUnused(profileDirectory, createNativeBrowserProbe({
      clock: this.#options.clock, scheduler: this.#options.scheduler, launchTimeoutMs: this.#options.config.timeouts.sessionAcquireMs,
      closeProofMs: this.#options.config.browser.closeProofMs, signal: new AbortController().signal,
    }), async unused => { unused.remove(); }, this.#rootInput(profileDirectory, null));
  }

  async closeTab(page: Page, closeMain: boolean): Promise<void> {
    const descendants = async () => {
      const family = new Set([page]);
      const candidates = await Promise.all(page.context().pages().map(async candidate => ({ candidate, opener: await candidate.opener() })));
      for (let size = 0; size !== family.size;) {
        size = family.size;
        for (const { candidate, opener } of candidates) if (opener !== null && family.has(opener)) family.add(candidate);
      }
      if (!closeMain) family.delete(page);
      return [...family].filter(candidate => !candidate.isClosed());
    };
    await Promise.all((await descendants()).map(tab => tab.close({ runBeforeUnload: false })));
    if ((await descendants()).length !== 0) throw new Error("Shared browser tab closure is unproved");
  }

}
export function workflowChromium(options: Options) {
  return new WorkflowChromium(options);
}

type NativeTab = Readonly<{ context: BrowserContext; pipe: CdpPipe; revision: number; tabId?: number }>;
interface LaunchState {
  readonly custody: BrowserRootLaunch;
  readonly mode: BrowserPresentationMode;
  readonly profileDirectory: string;
  readonly tabs: WeakMap<Page, NativeTab>;
}
type OpenedChromium = Readonly<{ context: BrowserContext; pipe: CdpPipe; process: OwnedBrowserProcess }>;
type ChromiumCloseState = "closing" | "uncertain";

async function openChromium(options: Options, state: LaunchState) {
  const { custody, mode, profileDirectory } = state, { config } = options;
  const extensionDirectory = join(profileDirectory, "relay-extension");
  let process: OwnedBrowserProcess | undefined, pipe: CdpPipe | undefined;
  let context: BrowserContext | undefined, launched = false;
  try {
    mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
    if (config.features.duoWebAuthn) {
      deleteOwnedExtension(config.paths.browserProfileRoot, extensionDirectory);
      stageFastDuoExtension(config.paths.duoExtensionDir, extensionDirectory, "workflow");
    }
    captureWorkflowHostDirectory(custody);
    launched = true;
    context = await DEFAULT_BROWSER_LAUNCHER.launch({
      profileDirectory, extensionDirectory,
      headless: mode === "headless", acceptDownloads: false, downloadsPath: config.paths.downloadsDir,
      viewport: null, timeoutMs: config.timeouts.sessionAcquireMs,
      ...(config.features.duoWebAuthn ? {} : { nativeOnly: true }),
      ownedProcess: owned => { process = owned; }, sharedPipe: owned => { pipe = owned; },
    });
    if (process === undefined || pipe === undefined) throw new Error("Shared Chromium ownership is unavailable");
    custody.opened();
  } catch (error) {
    const spawnRefused = process === undefined && error instanceof ChromiumSpawnRefusedError;
    if (launched && (context !== undefined || (!spawnRefused && process?.exited() !== true))) refuseLaunch(custody, error, process === undefined ? undefined
      : chromiumCloser(options, state, { process, context }, "uncertain"));
    custody.closing();
    custody.closed();
    profileReservations.delete(profileDirectory);
    throw error;
  }
  return hostBrowser(options, state, { context, pipe, process });
}

function refuseLaunch(custody: BrowserRootLaunch, error: unknown, recover: (() => Promise<void>) | undefined): never {
  try { return custody.uncertain(error); }
  catch (failure) {
    if (recover === undefined) throw failure;
    throw new UncertainHostedBrowserLaunch(failure, recover);
  }
}

function hostBrowser(options: Options, state: LaunchState, opened: OpenedChromium) {
  const { custody, mode, tabs } = state, { config } = options;
  const { context, pipe } = opened;
  const native = { context, pipe, revision: custody.generation };
  return {
    async openTab(capture: (page: Page) => void) {
      const page = await context.newPage();
      capture(page);
      // Chromium can leave Playwright waiting for a main-world context until the first committed navigation.
      await page.goto("about:blank", { timeout: config.timeouts.navigationMs });
      if (mode === "headed") await fitNativeWindow(page);
      else await page.setViewportSize({ width: config.display.screenWidth, height: config.display.screenHeight });
      tabs.set(page, config.features.duoWebAuthn ? { ...native, tabId: await workflowExtensionTabId(context, page, config) } : native);
      return page;
    },
    clearDuoState: () => pipe.deleteCookies(DUO_COOKIE_DOMAIN),
    onDisconnect(callback: () => void) { context.on("close", callback); },
    close: chromiumCloser(options, state, opened),
  };
}

function chromiumCloser(options: Options, { custody, profileDirectory }: LaunchState,
  { context, process }: Readonly<{ context: BrowserContext | undefined; process: OwnedBrowserProcess }>, initial: ChromiumCloseState = "closing") {
  const { clock, scheduler, config } = options, closeProofMs = config.browser.closeProofMs;
  const lifecycle = context === undefined ? undefined : observeContextLifecycle(context);
  const probe = createNativeBrowserProbe({ clock, scheduler, closeProofMs, launchTimeoutMs: config.timeouts.sessionAcquireMs, signal: new AbortController().signal });
  const proveClosed = async (graceful?: true) => {
    if (!process.exited()) await process.stop(closeProofMs, graceful);
    if (context !== undefined && lifecycle?.closed() === false) {
      await closeContextWithProof({ clock, scheduler, closeProofMs }, context, lifecycle, "workflow-host", "worker-stop");
    }
    if (!process.exited() || context?.pages().some(page => !page.isClosed()) === true) throw new Error("Shared Chromium closure is unproved");
  };
  let attempt: Promise<void> | undefined, phase = initial;
  const assertReservation = () => {
    if (!profileReservations.has(profileDirectory)) throw new Error("Shared browser launch lost its profile reservation");
  };
  return (recover?: true) => attempt ??= Promise.resolve().then(async () => {
    if (phase === "uncertain") await custody.recover(probe, assertReservation, () => proveClosed());
    else {
      try {
        custody.closing();
        await proveClosed(recover ? undefined : true);
        custody.closed();
      } catch (error) { phase = "uncertain"; custody.uncertain(error); }
    }
    profileReservations.delete(profileDirectory);
  }).then(undefined, (error: unknown) => { attempt = undefined; throw error; });
}
