import { readProtectedCredentials } from "../../../models/config/secrets.js";
import type { ExclusiveSessionLease } from "../../../models/sessions/exclusive-session-lease.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { BrowserDeadlineScheduler, PersistentContextLauncher } from "./native-browser.js";
import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import type { BrowserRoots } from "../../storage/browser-roots.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { DuoSigningSource } from "../../storage/configuration/duo-signing.js";
import { ProfileCustodyUnavailableError, profileReservations, assertPrivateProfilePath, workerProfileDirectory } from "../../storage/browser-roots.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import type { WorkerBrowserResource, WorkerBrowserSessionFactory } from "../../../workflow-kit/session.js";
import type { RuntimeIsolation } from "../../../models/config/define-runtime-isolation.js";
import type { Clock } from "../../../rules/time/clock.js";
import { RuntimeInstanceSchema, resolveSystemEntryUrl } from "../../../models/config/instance.js";
import type { RuntimeInstance } from "../../../models/config/instance.js";
import { AbsolutePathSchema } from "../../../models/config/schema.js";
import type { Config } from "../../../models/config/schema.js";
import { BrowserPresentationModeSchema } from "../../../models/run/envelope.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import { BrowserSessionIdSchema, BrowserSystemIdSchema, FingerprintSchema, WorkerIdSchema, WorkflowIdSchema, PositiveIntSchema } from "../../../rules/identity/ids.js";
import type { BrowserSystemId, Fingerprint, WorkerId, WorkflowId } from "../../../rules/identity/ids.js";
import { requireSecret, type ProtectedSecretSource } from "../../../models/config/secrets.js";
import { assertAuthenticatedApplication } from "../../systems/browser-shared/authenticated-application.js";
import type { AuthenticatedApplicationEvidence } from "../../systems/browser-shared/login-contract.js";
import { BROWSER_SYSTEM_BINDINGS } from "./system-bindings.js";
import type { BrowserSystemBinding, BrowserSystemBindings } from "./system-bindings.js";
import type { DebugEvent } from "../../../models/events/timeline.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { WORKFLOW_BROWSER_DIRECTORY } from "../../storage/browser-root-contract.js";
import type { WorkflowBrowserClient } from "./workflow-browser-client.js";

export { ProfileCustodyUnavailableError, PROFILE_CUSTODY_UNAVAILABLE_TEXT, workerProfileDirectory } from "../../storage/browser-roots.js";
export type { BrowserDeadlineScheduler, PersistentContextLauncher } from "./native-browser.js";
import { SessionCustody, DuoProvisioningError, type SessionRequest, type SessionPlan } from "./session-custody.js";
import { createSessionResource } from "./session-resource.js";
export { DuoProvisioningError };

export const BrowserProfileAdmissionSchema = z.strictObject({
  workerId: WorkerIdSchema, system: BrowserSystemIdSchema, instance: RuntimeInstanceSchema,
  configFingerprint: FingerprintSchema, browserMode: BrowserPresentationModeSchema,
  signInFingerprint: FingerprintSchema,
  profileDirectory: AbsolutePathSchema, profileRevision: PositiveIntSchema,
  resetRequired: z.boolean(),
});
export type BrowserProfileAdmission = z.infer<typeof BrowserProfileAdmissionSchema>;

export interface BrowserSessionFactoryOptions {
  readonly browserRoots: BrowserRoots;
  readonly browserOwner: Readonly<{ database: AuthorityDatabase; profileId: string }>;
  readonly config: Config;
  readonly duo?: DuoSigningSource;
  readonly protectedSecrets: ProtectedSecretSource;
  readonly isolation: RuntimeIsolation;
  readonly clock: Clock;
  readonly scheduler: BrowserDeadlineScheduler;
  readonly newSessionId: () => string;
  readonly assertCurrent: (workerId: WorkerId) => void;
  readonly slotOrdinal: (workerId: WorkerId, system: BrowserSystemId) => number;
  readonly admitProfile: (input: Readonly<{ workerId: WorkerId; system: BrowserSystemId; instance: RuntimeInstance;
    configFingerprint: Fingerprint; signInFingerprint: Fingerprint; browserMode: BrowserPresentationMode; profileDirectory: string }>, purpose?: "acquire" | "cleanup") => Promise<BrowserProfileAdmission>;
  readonly bindings?: BrowserSystemBindings;
  readonly launcher?: PersistentContextLauncher;
  readonly host?: WorkflowBrowserClient;
  readonly onAuthenticationEvidence?: (evidence: AuthenticatedApplicationEvidence) => void;
  readonly duoLoadDiagnosticWorkflows?: readonly string[];
  readonly onNavigation?: (url: string) => void;
  readonly onDebug?: (workerId: WorkerId, event: Pick<DebugEvent, "phase" | "correlationId"> & Partial<Pick<DebugEvent, "code" | "durationMs" | "pinned" | "message" | "stack" | "reason" | "area">>) => void;
}

function browserModeFor(
  requested: BrowserPresentationMode | undefined,
  configuredHeadless: boolean,
): BrowserPresentationMode {
  const configured = configuredHeadless ? "headless" : "headed";
  return BrowserPresentationModeSchema.parse(requested === undefined ? configured : requested);
}

export function assertFastDuoReady(config: Config, duo?: DuoSigningSource): void {
  if (!config.features.duoWebAuthn) return;
  const manifest = join(config.paths.duoExtensionDir, "workflow-manifest.json");
  let isFile: boolean;
  try {
    isFile = statSync(manifest).isFile();
  } catch (error) {
    throw new Error(
      `Fast Duo extension is not loadable: ${manifest} is unreadable. Duo cannot clear unattended without it; place the unpacked extension there or set features.duoWebAuthn=false and expect a manual prompt.`,
      { cause: error },
    );
  }
  if (!isFile) {
    throw new Error(`Fast Duo extension is not loadable: ${manifest} is not a regular file`);
  }
  if (duo === undefined) throw new DuoProvisioningError();
  duo.assertCurrent();
  duo.credentials();
}

function bindingFor(bindings: BrowserSystemBindings, system: BrowserSystemId): BrowserSystemBinding {
  const binding = bindings[system];
  if (binding === undefined) {
    throw new Error(
      `${system} has no landed browser-session binding (driver + login recipe); refusing to open a browser that cannot be used`,
    );
  }
  return binding;
}

export class PlaywrightWorkerSessionFactory implements WorkerBrowserSessionFactory {
  readonly #options: BrowserSessionFactoryOptions;
  readonly #custody: SessionCustody;
  readonly #bindings: BrowserSystemBindings;
  readonly sharedBrowserHost: boolean;

  constructor(options: BrowserSessionFactoryOptions) {
    this.#options = options;
    this.#bindings = options.bindings ?? BROWSER_SYSTEM_BINDINGS;
    this.#custody = new SessionCustody(options);
    this.sharedBrowserHost = options.host !== undefined;
  }

  async probeProfile(input: Parameters<WorkerBrowserSessionFactory["probeProfile"]>[0]): Promise<void> {
    return this.#custody.probeProfile(input);
  }

  async #plan(input: SessionRequest): Promise<SessionPlan> {
    const { config, host } = this.#options;
    const workerId = WorkerIdSchema.parse(input.workerId);
    const state: SessionPlan["state"] = {};
    const assertCurrent = (): void => {
      if (state.refusal !== undefined) throw state.refusal.error;
      this.#options.assertCurrent(workerId);
      if (state.hosted?.page.isClosed()) throw new Error("Shared browser attachment is disconnected");
    };
    assertCurrent();
    WorkflowIdSchema.parse(input.workflowId);
    const system = BrowserSystemIdSchema.parse(input.system);
    const configFingerprint = FingerprintSchema.parse(input.configFingerprint);
    const browserMode = browserModeFor(input.browserMode, config.browser.headless);
    const instance = RuntimeInstanceSchema.parse(input.instance);
    const binding = bindingFor(this.#bindings, system);
    if ((binding.exclusive === true) !== input.exclusive) throw new Error("browser-session-exclusivity-mismatch");
    if (input.signal.aborted) throw new Error(`${system} browser session open was cancelled before launch`);
    const profileDirectory = host === undefined ? workerProfileDirectory({
      profileRoot: config.paths.browserProfileRoot,
      slotOrdinal: this.#options.slotOrdinal(workerId, system), system,
    }) : join(config.paths.browserProfileRoot, WORKFLOW_BROWSER_DIRECTORY);
    const signInFingerprint = browserSignInFingerprint(config, this.#options.protectedSecrets, { system, instance, duo: this.#options.duo });
    const profileIdentity = { workerId, system, instance, configFingerprint, signInFingerprint, browserMode, profileDirectory };
    const { profileRevision, resetRequired, ...admittedIdentity } = host === undefined
      ? BrowserProfileAdmissionSchema.parse(await this.#options.admitProfile(profileIdentity))
      : { ...profileIdentity, profileRevision: 1, resetRequired: false };
    assertCurrent();
    if (canonicalJsonStringify(admittedIdentity) !== canonicalJsonStringify(profileIdentity)) throw new ProfileCustodyUnavailableError();
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    assertPrivateProfilePath(config.paths.browserProfileRoot, profileDirectory);
    assertFastDuoReady(config, this.#options.duo);
    const sessionId = BrowserSessionIdSchema.parse(this.#options.newSessionId());
    const exclusiveLease = input.exclusive ? await this.#acquireExclusiveSession({
      workerId, workflowId: input.workflowId, sessionId, system, instance, signal: input.signal, assertCurrent,
      extendAcquisition: input.extendAcquisition, replacesSessionId: input.replacesSessionId, remainingMs: input.acquisitionRemainingMs,
    }) : undefined;
    return { ...profileIdentity, input, profileRevision, resetRequired, binding, sessionId, exclusiveLease, assertCurrent, state };
  }

  async open(input: SessionRequest): Promise<WorkerBrowserResource> {
    const plan = await this.#plan(input);
    const { system, exclusiveLease, assertCurrent } = plan;
    const connection = await this.#custody.launch(plan);
    const { closeBrowser, context } = connection;
    try {
      await this.#custody.provision(plan, connection);
      assertCurrent();
      const page = plan.state.hosted?.page ?? context.pages()[0] ?? await context.newPage();
      assertCurrent();
      return createSessionResource(plan, connection, page, { options: this.#options, reset: this.#resetToNeutralState.bind(this) });
    } catch (error) {
      try {
        await closeBrowser("login-failed");
        if (exclusiveLease !== undefined) this.#options.browserOwner.database.authority.exclusiveSessionLeases.release(exclusiveLease, this.#options.clock.now().toISOString());
      } catch (closeError) {
        throw new BrowserSessionClosureUnprovedError(
          [error, closeError],
          `${system} browser session setup failed and its context could not be proven closed`,
          { cause: closeError },
        );
      }
      throw error;
    }
  }

  async discardProfile(input: Readonly<{
    workerId: WorkerId;
    system: BrowserSystemId;
    instance?: string;
    configFingerprint: Fingerprint;
    browserMode?: BrowserPresentationMode;
  }>): Promise<Readonly<{ profileDirectory: string }>> {
    const { config } = this.#options;
    this.#options.assertCurrent(input.workerId);
    if (this.#options.host !== undefined) {
      const profileDirectory = await this.#options.host.discard(join(config.paths.browserProfileRoot, WORKFLOW_BROWSER_DIRECTORY), input.system);
      return Object.freeze({ profileDirectory });
    }
    const browserMode = browserModeFor(input.browserMode, config.browser.headless);
    const profileDirectory = workerProfileDirectory({
      profileRoot: config.paths.browserProfileRoot,
      slotOrdinal: this.#options.slotOrdinal(input.workerId, input.system),
      system: input.system,
    });
    const instance = RuntimeInstanceSchema.parse(input.instance);
    const identity = { ...input, instance, browserMode, profileDirectory, signInFingerprint: browserSignInFingerprint(config,
      this.#options.protectedSecrets, { system: input.system, instance, duo: this.#options.duo }) };
    const { profileRevision: _revision, resetRequired: _reset, ...admitted } = BrowserProfileAdmissionSchema.parse(await this.#options.admitProfile(identity, "cleanup"));
    this.#options.assertCurrent(input.workerId);
    if (canonicalJsonStringify(admitted) !== canonicalJsonStringify(identity)) throw new ProfileCustodyUnavailableError();
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    assertPrivateProfilePath(config.paths.browserProfileRoot, profileDirectory);
    await this.#custody.discard(input.workerId, profileDirectory, identity.signInFingerprint);
    return Object.freeze({ profileDirectory });
  }

  async #resetToNeutralState(plan: SessionPlan, page: Page, signal: AbortSignal,
    recordEvidence: (evidence: AuthenticatedApplicationEvidence) => void): Promise<void> {
    const { binding, instance, assertCurrent, workerId, system } = plan;
    const label = `worker ${workerId} ${system} session`;
    const { config } = this.#options;
    if (signal.aborted) {
      throw new Error(`${binding.system} neutral reset was cancelled before navigation`);
    }
    const entry = resolveSystemEntryUrl(config, binding.system, instance, label);
    assertCurrent();
    await page.goto(entry, {
      waitUntil: "domcontentloaded",
      timeout: config.timeouts.navigationMs,
    });
    assertCurrent();
    await assertAuthenticatedApplication(
      binding.system,
      { page, config, recordEvidence, assertCurrent },
      binding.verifyAuthenticated,
      "the neutral reset did not land on the authenticated application; the session is no longer reusable",
    );
  }

  async #acquireExclusiveSession(input: Readonly<{ workerId: WorkerId; workflowId: WorkflowId; sessionId: string; system: BrowserSystemId; instance: RuntimeInstance;
    signal: AbortSignal; assertCurrent: () => void; remainingMs?: () => number; extendAcquisition?: () => void; replacesSessionId?: string }>): Promise<ExclusiveSessionLease> {
    const entry = new URL(resolveSystemEntryUrl(this.#options.config, input.system, input.instance, `${input.system} identity lease`));
    const account = requireSecret("ucpathUserId", this.#options.protectedSecrets).trim().toLocaleLowerCase("en-US");
    if (account.length === 0) throw new Error("onbase-session-identity-unavailable");
    const identityKey = sha256Hex(canonicalJsonStringify({ application: new URL(".", entry).href, account }));
    const { sessionAcquireMs } = this.#options.config.timeouts;
    let deadline = this.#options.clock.monotonicMs() + sessionAcquireMs;
    for (;;) {
      input.signal.throwIfAborted(); input.assertCurrent();
      const outcome = this.#options.browserOwner.database.authority.exclusiveSessionLeases.acquire({ identityKey,
        workerId: input.workerId, sessionId: input.sessionId, now: this.#options.clock.now().toISOString(),
        ...(input.replacesSessionId === undefined ? {} : { replacesSessionId: input.replacesSessionId }) });
      if (outcome.state === "acquired") return outcome.lease;
      if (outcome.lease.workerId !== input.workerId
        && this.#options.browserOwner.database.authority.runs.listActiveOwners(input.workflowId).some(owner => owner.workerId === outcome.lease.workerId)) {
        deadline = this.#options.clock.monotonicMs() + sessionAcquireMs; input.extendAcquisition?.();
      }
      const remaining = Math.min(deadline - this.#options.clock.monotonicMs(), input.remainingMs?.() ?? Infinity);
      if (remaining <= 0) throw new OnbaseSessionHeldError();
      await new Promise<void>((resolve, reject) => {
        const timer = this.#options.scheduler.schedule(this.#options.clock.monotonicMs() + Math.min(200, remaining), () => {
          input.signal.removeEventListener("abort", aborted); resolve();
        });
        const aborted = () => {
          timer.cancel();
          const cause: unknown = input.signal.reason;
          reject(cause instanceof Error ? cause : new Error("onbase-session-acquisition-cancelled", { cause }));
        };
        input.signal.addEventListener("abort", aborted, { once: true });
        if (input.signal.aborted) { input.signal.removeEventListener("abort", aborted); aborted(); }
      });
    }
  }
}

export function browserSignInFingerprint(config: Config, secrets: ProtectedSecretSource,
  { system, instance, duo }: Readonly<{ system: BrowserSystemId; instance: RuntimeInstance; duo?: DuoSigningSource }>): Fingerprint {
  const { entries } = readProtectedCredentials(secrets);
  const urls = system === "new-kronos" ? config.urls.newKronos : system === "old-kronos" ? config.urls.oldKronos : config.urls[system];
  return FingerprintSchema.parse(sha256Hex(canonicalJsonStringify({ system, instance, urls,
    credentialIds: { userId: entries.ucpathUserId?.valueId ?? null, password: entries.ucpathPassword?.valueId ?? null },
    duo: { enabled: config.features.duoWebAuthn, extensionPath: config.paths.duoExtensionDir, publicIdentity: config.features.duoWebAuthn
      ? (() => { if (duo === undefined) throw new DuoProvisioningError(); duo.assertCurrent(); return duo.identity(); })() : null },
  })));
}

export class OnbaseSessionHeldError extends Error {
  readonly code = "ONBASE_SESSION_HELD";
  constructor() { super(ERROR_CATALOG.ONBASE_SESSION_HELD.text); this.name = "OnbaseSessionHeldError"; }
}
