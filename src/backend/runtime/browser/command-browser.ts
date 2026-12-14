import { mkdirSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrowserContext } from 'playwright';
import { z } from 'zod';
import { CatalogedAggregateError, CatalogedError } from '../../../models/failures/cataloged-error.js';
import { requireSecret } from '../../../models/config/secrets.js';
import { FingerprintSchema } from '../../../rules/identity/ids.js';
import type { Clock } from '../../../rules/time/clock.js';
import { assertDuoCeremonyLeaseToken, type DuoCeremonyLeaseToken } from '../../../workflow-kit/duo-ceremony-lease.js';
import type { CommandBrowserInput, CommandBrowserContext, CommandBrowserScope } from '../../systems/browser-shared/command-session.js';
import type { RuntimeAdmission } from '../../storage/admission/admission.js';
import { requireRuntimeAdmission } from '../../storage/admission/admission-identity.js';
import { admitCommandBrowser, commandProfileDirectory, createBrowserRoots, profileReservations, assertPrivateProfilePath, type BrowserRootLaunchInput } from '../../storage/browser-roots.js';
import { fsyncPath } from '../../storage/private-path.js';
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from '../../storage/source-closure.js';
import type { DuoCeremonyLeaseRepository } from '../../storage/sqlite/authority-repositories.js';
import { composeDuoCeremonyGateFactory } from '../gates/duo-ceremony-gate.js';
import type { DuoCeremonyGateHandle } from '../gates/duo-ceremony-gate.js';
import { assertFastDuoReady, browserSignInFingerprint } from './browser-session-factory.js';
import { createNativeBrowserProbe, DEFAULT_BROWSER_LAUNCHER, closeContextWithProof, observeContextLifecycle, chromiumProfileInUse, type BrowserDeadlineScheduler, type PersistentContextLauncher } from './native-browser.js';
import { stageFastDuoExtension } from './fast-duo-extension.js';
import type { createParentLoginMutex } from './parent-login-mutex.js';
import { provisionWorkflowDuo } from './workflow-duo-provider.js';

export class CommandBrowserError extends CatalogedError<'COMMAND_BROWSER_BUSY' | 'COMMAND_BROWSER_CANCELLED' | 'COMMAND_BROWSER_UNAVAILABLE'> {
  constructor(code: 'COMMAND_BROWSER_BUSY' | 'COMMAND_BROWSER_CANCELLED' | 'COMMAND_BROWSER_UNAVAILABLE', options?: ErrorOptions) {
    super(code, { disposition: "refused", retryable: false, wireText: "catalog" }, undefined, options);
    this.name = 'CommandBrowserError';
  }
}
export class CommandBrowserClosureError extends CatalogedAggregateError<'COMMAND_BROWSER_CLOSURE_UNPROVED'> {
  constructor(errors: readonly unknown[]) {
    super('COMMAND_BROWSER_CLOSURE_UNPROVED', { disposition: "failed", retryable: false, wireText: "catalog" }, errors);
    this.name = 'CommandBrowserClosureError';
  }
}
type NativeLaunchOutcome = Readonly<{ state: 'opened'; context: BrowserContext }>
  | Readonly<{ state: 'profile-in-use'; error: unknown }>
  | Readonly<{ state: 'rejected-uncertain'; error: unknown }>;
type NativeLaunchState = NativeLaunchOutcome | Readonly<{ state: 'not-attempted' }> | Readonly<{ state: 'launching' }>;

function commandLoginScope(acquire: ReturnType<typeof createParentLoginMutex> | undefined, signal: AbortSignal, assertCurrent: () => void) {
  let release: (() => void) | undefined;
  const close = () => { release?.(); release = undefined; };
  const withLogin = acquire === undefined ? undefined : async <Value>(run: () => Promise<Value>) => {
    assertCurrent();
    release = await acquire(signal);
    assertCurrent();
    const result = await run();
    assertCurrent();
    close();
    return result;
  };
  return { withLogin, close };
}

type Options = Readonly<{
  admission: RuntimeAdmission; leases: DuoCeremonyLeaseRepository; clock: Clock; scheduler: BrowserDeadlineScheduler;
  recordEvidence: (event: Readonly<{ commandId: string; system: 'sharepoint'; phase: 'authenticated' }>) => void;
  launcher?: PersistentContextLauncher;
  acquireLogin?: ReturnType<typeof createParentLoginMutex>;
}>;
type Active = { acquired?: boolean; controller: AbortController; completion: Promise<void>; failure?: CommandBrowserClosureError };

function commandManager(options: Options) {
  const admission = requireRuntimeAdmission(options.admission), profileId = admission.profileBinding.profileId;
  admission.assertProfileRuntime();
  const lifetime = admission.lifetime, roots = createBrowserRoots(admission), launcher = options.launcher ?? DEFAULT_BROWSER_LAUNCHER;
  return { admission, profileId, lifetime, roots, launcher, options, active: undefined as Active | undefined, closing: false };
}

type Manager = ReturnType<typeof commandManager>;
type Command = { manager: Manager; input: CommandBrowserInput; entry: Active; assertCurrent: () => void };

function browserSession(command: Command) {
  const { input, entry: { controller }, assertCurrent, manager: { admission, profileId, options } } = command;
  const config = input.config, { clock, scheduler } = options;
  const capability = admitCommandBrowser(admission, { commandId: input.commandId, requestDigest: input.requestDigest, profileRoot: config.paths.browserProfileRoot });
  const directory = commandProfileDirectory(config.paths.browserProfileRoot);
  const rootInput: BrowserRootLaunchInput = { profileId, profileRoot: config.paths.browserProfileRoot, profileDirectory: directory,
    owner: { kind: 'command', capability }, credentialFingerprint: null };
  const deadline = clock.monotonicMs() + config.timeouts.sessionAcquireMs;
  const timer = scheduler.schedule(deadline, () => controller.abort(new CommandBrowserError('COMMAND_BROWSER_CANCELLED')));
  const login = commandLoginScope(options.acquireLogin, controller.signal, assertCurrent);
  return { ...command, directory, rootInput, deadline, timer, login, capability,
    proven: false, reserved: false, setupReady: false, callbackStarted: false };
}

type Session = ReturnType<typeof browserSession> & {
  context?: BrowserContext;
  lifecycle?: ReturnType<typeof observeContextLifecycle>;
  launch?: ReturnType<Manager['roots']['beginLaunch']>;
  broker?: Awaited<ReturnType<typeof provisionWorkflowDuo>>;
  gate?: DuoCeremonyGateHandle;
  signing?: DuoCeremonyLeaseToken;
  nativeLaunch: NativeLaunchState;
  closePromise?: Promise<void>;
};

function retain(session: Session, errors: readonly unknown[]): never {
  const { manager: { admission, lifetime }, directory, context, lifecycle, nativeLaunch, broker, launch, capability, entry } = session;
  const failure = retainAuthoritySourceClosure(errors, { admission, directory: { directory, context, lifecycle, nativeLaunch, broker, launch, capability, entry } });
  admission.retainSourceClosure(failure); lifetime.retainSourceClosure(failure);
  entry.failure = new CommandBrowserClosureError([...errors, failure]); throw entry.failure;
}

async function closeNative(session: Session, closeDeadline: number, nativeErrors: unknown[]) {
  const { clock, scheduler } = session.manager.options;
  if (session.context !== undefined && session.lifecycle !== undefined) {
    try { await closeContextWithProof({ clock, scheduler, closeProofMs: Math.max(0, closeDeadline - clock.monotonicMs()) }, session.context, session.lifecycle, { system: 'sharepoint', reason: 'poisoned' }); }
    catch (error) { nativeErrors.push(error); }
  } else if (session.nativeLaunch.state === 'launching' || session.nativeLaunch.state === 'rejected-uncertain' || session.nativeLaunch.state === 'opened')
    nativeErrors.push(new Error('command-native-launch-unproved'));
}

function settleLaunch(session: Session, nativeErrors: unknown[]) {
  const { directory } = session;
  if (nativeErrors.length === 0) {
    try {
      session.launch?.closed();
      session.proven = true;
      if (session.reserved) {
      profileReservations.delete(directory);
      session.reserved = false;
    }
    } catch (error) { nativeErrors.push(error); }
  }
  if (nativeErrors.length > 0) {
    try { session.launch?.uncertain(new CommandBrowserClosureError(nativeErrors)); } catch (error) { nativeErrors.push(error); }
  }
}

async function closeSession(session: Session) {
  const { manager: { options: { clock, scheduler } }, input: { config } } = session;
  const errors: unknown[] = [], nativeErrors: unknown[] = [];
  try { session.launch?.closing(); } catch (error) { nativeErrors.push(error); }
  const closeDeadline = clock.monotonicMs() + config.browser.closeProofMs;
  if (session.broker !== undefined) {
    let timeout: ReturnType<BrowserDeadlineScheduler['schedule']> | undefined;
    try { await Promise.race([session.broker.stop(), new Promise<never>((_resolve, reject) => {
      timeout = scheduler.schedule(closeDeadline, () => reject(new CommandBrowserClosureError([new Error('command-duo-close-unproved')])));
    })]); } catch (error) { errors.push(error); }
    finally { timeout?.cancel(); }
  }
  await closeNative(session, closeDeadline, nativeErrors);
  try { session.gate?.dispose(); } catch (error) { errors.push(error); }
  settleLaunch(session, nativeErrors);
  if (errors.length || nativeErrors.length) retain(session, [...errors, ...nativeErrors]);
}

async function launchBrowser(session: Session) {
  const { manager: { admission, profileId, roots, launcher, options: { clock, scheduler } }, input, assertCurrent, directory, deadline, rootInput } = session;
  const { config } = input;
  assertFastDuoReady(config, input.duo); assertCurrent();
  const fingerprint = browserSignInFingerprint(config, input.protectedSecrets, { system: 'sharepoint', instance: 'prod', duo: input.duo });
  const known = roots.inventory().roots.find(row => join(admission.browserRegistry.captureBrowserRegistryContext().machineRoot, row.directory) === directory && row.profileId === profileId);
  if (known !== undefined) {
    assertCurrent();
    const cleanupSignal = new AbortController().signal;
    await roots.withUnused(directory, createNativeBrowserProbe({ launcher, clock, scheduler, closeProofMs: config.browser.closeProofMs,
      launchTimeoutMs: config.timeouts.sessionAcquireMs, signal: cleanupSignal }), async unused => {
        unused.remove(); unused.assertCurrent();
        const parent = dirname(directory);
        assertPrivateProfilePath(config.paths.browserProfileRoot, parent);
        rmdirSync(parent); fsyncPath(config.paths.browserProfileRoot);
      }, rootInput);
    assertCurrent();
  }

  session.launch = roots.beginLaunch({ ...rootInput, credentialFingerprint: fingerprint });
  profileReservations.add(directory);
  session.reserved = true;
  assertPrivateProfilePath(config.paths.browserProfileRoot, directory);
  mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
  const extensionDirectory = join(directory, 'relay-extension');
  if (config.features.duoWebAuthn) { mkdirSync(directory, { recursive: true, mode: 0o700 }); stageFastDuoExtension(config.paths.duoExtensionDir, extensionDirectory, 'workflow'); }
  assertCurrent();
  session.nativeLaunch = { state: 'launching' };
  const outcome = await launcher.launch({ profileDirectory: directory, headless: config.browser.headless, extensionDirectory,
    ...(config.features.duoWebAuthn ? {} : { nativeOnly: true }), acceptDownloads: true, downloadsPath: config.paths.downloadsDir,
    viewport: config.browser.headless ? { width: config.display.screenWidth, height: config.display.screenHeight } : null,
    timeoutMs: Math.max(1, deadline - clock.monotonicMs()) }).then(
    (opened): NativeLaunchOutcome => ({ state: 'opened', context: opened }),
    (error: unknown): NativeLaunchOutcome => chromiumProfileInUse(error)
      ? { state: 'profile-in-use', error } : { state: 'rejected-uncertain', error },
  );
  session.nativeLaunch = outcome;
  if (outcome.state !== 'opened') throw outcome.error;
  session.context = outcome.context;
  session.lifecycle = observeContextLifecycle(session.context);
  session.launch.opened();
  return session.context;
}

async function useBrowser<Result>(session: Session, context: BrowserContext, use: (browser: CommandBrowserContext) => Promise<Result>): Promise<Result> {
  const { input, manager: { options }, entry: { controller }, assertCurrent, deadline, login } = session;
  const { config } = input;
  assertCurrent();
  const { clock, scheduler } = options;
  session.gate = composeDuoCeremonyGateFactory({ config, duo: input.duo, leases: options.leases, clock, scheduler }).openGate({
    commandId: input.commandId, system: 'sharepoint', envelopeDeadlineMonotonicMs: () => deadline,
    cancelCeremony: error => controller.abort(error), signal: controller.signal });
  const credentials = { userId: requireSecret('ucpathUserId', input.protectedSecrets), password: requireSecret('ucpathPassword', input.protectedSecrets) };
  assertCurrent();
  if (config.features.duoWebAuthn) {
    const source = input.duo;
    if (source === undefined) throw new CommandBrowserError('COMMAND_BROWSER_UNAVAILABLE');
    session.broker = await provisionWorkflowDuo({ context, config, source, accountName: credentials.userId,
      assertOwner: assertCurrent, assertSigningScope: () => {
        assertCurrent();
        assertDuoCeremonyLeaseToken(session.signing, { system: 'sharepoint' });
        if (session.signing.holder.commandId !== input.commandId || session.signing.holder.workerId !== undefined || session.signing.credentialKey !== source.identity()
          || clock.nowMs() >= Date.parse(session.signing.expiresAt)) throw new CommandBrowserError('COMMAND_BROWSER_UNAVAILABLE');
      } });
  }
  assertCurrent();
  const page = context.pages()[0] ?? await context.newPage();
  session.setupReady = true;
  assertCurrent();
  session.callbackStarted = true;
  return use({ page, signal: controller.signal, assertCurrent, credentials, duoCeremony: session.gate,
    ...(login.withLogin === undefined ? {} : { withLogin: login.withLogin }),
    acquisitionRemainingMs: () => Math.max(0, deadline - clock.monotonicMs()),
    assertDuoCurrent: () => {
      assertCurrent();
      session.broker?.assertCurrent();
    },
    recordEvidence: evidence => { assertCurrent(); if (evidence.system !== 'sharepoint') throw new CommandBrowserError('COMMAND_BROWSER_UNAVAILABLE');
      options.recordEvidence({ commandId: input.commandId, system: 'sharepoint', phase: 'authenticated' }); },
    withDuoSigningScope: async (token, operation) => {
      assertCurrent(); assertDuoCeremonyLeaseToken(token, { system: 'sharepoint' });
      if (session.signing !== undefined || token.holder.commandId !== input.commandId || token.holder.workerId !== undefined) throw new CommandBrowserError('COMMAND_BROWSER_UNAVAILABLE');
      session.signing = token;
      try {
        const value = await operation();
        assertCurrent();
        return value;
      } finally { session.signing = undefined; }
    } });
}

function classifyBrowserFailure(session: Session, error: unknown) {
  if (session.callbackStarted || error instanceof CommandBrowserError || error === session.entry.controller.signal.reason || hasUnprovedSourceClosure(error)) return error;
  return new CommandBrowserError('COMMAND_BROWSER_UNAVAILABLE', { cause: error });
}

async function executeBrowser<Result>(command: Command, use: (browser: CommandBrowserContext) => Promise<Result>): Promise<Result> {
  command.assertCurrent();
  if (command.entry.acquired) throw new CommandBrowserError('COMMAND_BROWSER_BUSY');
  command.entry.acquired = true;
  const session: Session = { ...browserSession(command), nativeLaunch: { state: 'not-attempted' } };
  const { entry, entry: { controller }, timer, login, assertCurrent } = session;
  const close = () => session.closePromise ??= closeSession(session);
  const interrupted = () => {
    if (session.context !== undefined && session.setupReady) void close().catch((error: unknown) => {
      entry.failure = error instanceof CommandBrowserClosureError ? error : new CommandBrowserClosureError([error]);
    });
  };
  controller.signal.addEventListener('abort', interrupted, { once: true });
  let result: { value: Result } | undefined, primary: { error: unknown } | undefined;
  try {
    const context = await launchBrowser(session);
    result = { value: await useBrowser(session, context, use) };
    assertCurrent();
  } catch (error) { primary = { error: classifyBrowserFailure(session, error) }; }
  finally {
    timer.cancel(); controller.signal.removeEventListener('abort', interrupted);
    try { await close(); login.close(); }
    catch (cleanup) { primary = { error: primary === undefined ? cleanup : new CommandBrowserClosureError([primary.error, cleanup]) }; }
  }
  if (!session.proven && entry.failure === undefined) retain(session, [primary?.error ?? new Error('command-browser-close-unproved')]);
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new CommandBrowserError('COMMAND_BROWSER_UNAVAILABLE');
  return result.value;
}

function retainCommandFailure(entry: Active, error: unknown) {
  if (error instanceof CommandBrowserClosureError) entry.failure = error;
  else if (hasUnprovedSourceClosure(error)) entry.failure = new CommandBrowserClosureError([error]);
}

async function withCommand<T>(manager: Manager, input: CommandBrowserInput, body: (scope: CommandBrowserScope) => Promise<T>): Promise<T> {
  const { admission } = manager;
  z.uuid().parse(input.commandId); FingerprintSchema.parse(input.requestDigest);
  if (manager.closing || manager.active !== undefined) throw new CommandBrowserError('COMMAND_BROWSER_BUSY');
  input.signal.throwIfAborted(); input.assertCurrent(); admission.assertProfileRuntime();
  const controller = new AbortController();
  let finished: () => void = () => { throw new CommandBrowserError('COMMAND_BROWSER_UNAVAILABLE'); };
  const entry: Active = { controller, completion: new Promise<void>(resolve => { finished = resolve; }) };
  const cancel = () => controller.abort(new CommandBrowserError('COMMAND_BROWSER_CANCELLED', { cause: input.signal.reason }));
  input.signal.addEventListener('abort', cancel, { once: true });
  manager.active = entry;
  const assertCurrent = () => { input.signal.throwIfAborted(); controller.signal.throwIfAborted(); input.assertCurrent(); admission.assertProfileRuntime(); };
  let browserCompletion: Promise<void> | undefined, browserFailure: { error: unknown } | undefined;
  const scope: CommandBrowserScope = { signal: controller.signal, assertCurrent,
    withBrowser: use => {
      if (browserCompletion !== undefined) return Promise.reject(new CommandBrowserError('COMMAND_BROWSER_BUSY'));
      const result = executeBrowser({ manager, input, entry, assertCurrent }, use);
      browserCompletion = result.then(() => undefined, (error: unknown) => { browserFailure = { error }; });
      return result;
    } };
  let outcome: { value: T } | undefined, failure: { error: unknown } | undefined;
  try { assertCurrent(); outcome = { value: await body(scope) }; assertCurrent(); }
  catch (error) { failure = { error }; }
  finally {
    await browserCompletion;
    if (browserFailure !== undefined && browserFailure.error !== failure?.error) failure = { error: failure === undefined
      ? browserFailure.error : new AggregateError([failure.error, browserFailure.error], 'command-browser-operation-failed') };
    if (failure !== undefined) retainCommandFailure(entry, failure.error);
    input.signal.removeEventListener('abort', cancel);
    if (entry.failure === undefined) manager.active = undefined;
    finished();
  }
  if (failure !== undefined) throw failure.error;
  if (outcome === undefined) throw new CommandBrowserError('COMMAND_BROWSER_UNAVAILABLE');
  return outcome.value;
}

export function createCommandBrowserManager(options: Options) {
  const manager = commandManager(options);
  const owner = (id: string) => { if (id !== manager.profileId) throw new CommandBrowserError('COMMAND_BROWSER_UNAVAILABLE'); };
  return Object.freeze({ withCommand: <T>(input: CommandBrowserInput, body: (scope: CommandBrowserScope) => Promise<T>) => withCommand(manager, input, body),
    withBrowser: <T>(input: CommandBrowserInput, use: (context: CommandBrowserContext) => Promise<T>) => withCommand(manager, input, scope => scope.withBrowser(use)),
    hasUnquiescedWork(id: string): boolean {
      owner(id);
      return manager.active !== undefined;
    },
    requestCancellation(id: string): void {
      owner(id);
      manager.closing = true;
      manager.active?.controller.abort(new CommandBrowserError('COMMAND_BROWSER_CANCELLED'));
    },
    async awaitCancellation(): Promise<void> {
      if (!manager.closing) throw new CommandBrowserError('COMMAND_BROWSER_UNAVAILABLE');
      const entry = manager.active;
      if (entry !== undefined) {
        await entry.completion;
        if (entry.failure !== undefined) throw entry.failure;
      }
    },
  });
}
