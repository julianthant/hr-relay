import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import type { Clock } from "../../../rules/time/clock.js";
import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import { hasUnprovedSourceClosure } from "../../storage/source-closure.js";
import type { BrowserDeadlineScheduler } from "./native-browser.js";

const IDLE_MS = 300_000;
const WAIT_HEARTBEAT_MS = 5_000;

export type BrowserHostProfile = "shared" | "ucpath-overflow";

export class UncertainHostedBrowserLaunch extends BrowserSessionClosureUnprovedError {
  constructor(error: unknown, readonly recover: () => Promise<void>) {
    super([error], "Shared Chromium launch closure is unproved", { cause: error });
  }
}

interface Tab {
  isClosed(): boolean;
  close(options: { runBeforeUnload: false }): Promise<void>;
}

interface HostedBrowser<TabType extends Tab> {
  openTab(capture: (tab: TabType) => void): Promise<TabType>;
  clearDuoState(): Promise<void>;
  close(recover?: true): Promise<void>;
  onDisconnect(callback: () => void): void;
}

interface TabSlot<TabType extends Tab> {
  tab?: TabType;
  owner?: string;
  retiring?: true;
}

interface Profile<TabType extends Tab> {
  readonly kind: BrowserHostProfile;
  current?: Generation<TabType>;
  resetting?: Promise<void>;
  idle?: ReturnType<BrowserDeadlineScheduler["schedule"]>;
}

interface Generation<TabType extends Tab> {
  readonly profile: Profile<TabType>;
  readonly key: string;
  readonly browser: Promise<HostedBrowser<TabType>>;
  readonly tabs: Map<BrowserSystemId, TabSlot<TabType>[]>;
  readonly fingerprints: Map<BrowserSystemId, string>;
  readonly closure: PromiseWithResolvers<void>;
  active: number;
  state: "accepting" | "retired";
  closing?: Promise<void>;
  halted?: true;
  closed?: true;
}

export type BrowserTabLease = Readonly<{
  profile: BrowserHostProfile;
  assertCurrent(): void;
  readonly nativeClosed: Promise<void>;
  release(input: Readonly<{ closeTab: boolean; browserLost?: boolean }>): Promise<void>;
  recover(): Promise<void>;
}>;

type LaunchSettings = Readonly<{ features: Readonly<{ duoWebAuthn: boolean }>; paths: Readonly<{ duoExtensionDir: string }> }>;

interface TabRequest<Settings extends LaunchSettings = LaunchSettings> {
  readonly system: BrowserSystemId;
  readonly fingerprint: string;
  readonly signIn: string;
  readonly acquireMs: number;
  readonly owner: string;
  readonly profile?: BrowserHostProfile;
  readonly waiting?: () => void;
  readonly browserMode: BrowserPresentationMode;
  readonly config: Settings;
  readonly signal: AbortSignal;
}

const launchKey = (request: TabRequest): string => JSON.stringify([request.browserMode, request.config.features.duoWebAuthn, request.config.paths.duoExtensionDir, request.signIn]);

interface Options<TabType extends Tab, Settings extends LaunchSettings> {
  readonly clock: Clock;
  readonly scheduler: BrowserDeadlineScheduler;
  launch(mode: BrowserPresentationMode, config: Settings, profile: BrowserHostProfile): Promise<HostedBrowser<TabType>>;
  closeTab?(tab: TabType, closeMain: boolean): Promise<void>;
  readonly secondUcpathProfile?: boolean;
  onFault?(error: unknown): void;
}

class SharedBrowserHost<TabType extends Tab, Settings extends LaunchSettings> {
  readonly #profiles: Record<BrowserHostProfile, Profile<TabType>> = {
    shared: { kind: "shared" },
    "ucpath-overflow": { kind: "ucpath-overflow" },
  };
  #stopped = false;
  readonly #waiters = new Set<() => void>();
  readonly #options: Options<TabType, Settings>;

  constructor(options: Options<TabType, Settings>) { this.#options = options; }

  #notify(): void {
    for (const wake of this.#waiters) wake();
  }

  #wait(signal: AbortSignal, heartbeatMs?: number): Promise<void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const timer = heartbeatMs === undefined ? undefined : this.#options.scheduler.schedule(this.#options.clock.monotonicMs() + heartbeatMs, () => { wake(); });
      const cleanup = () => { this.#waiters.delete(wake); timer?.cancel(); signal.removeEventListener("abort", abort); };
      const wake = () => { cleanup(); resolve(); };
      const abort = () => {
        cleanup();
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : new Error("Shared browser wait was cancelled", { cause: reason }));
      };
      this.#waiters.add(wake);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  #stop(gen: Generation<TabType>, recover?: true): Promise<void> {
    if (gen.closing !== undefined) return gen.closing;
    const { profile } = gen;
    profile.idle?.cancel();
    gen.halted = true;
    const closing = gen.browser.then(
      browser => browser.close(recover),
      (error: unknown) => error instanceof UncertainHostedBrowserLaunch ? error.recover() : refuseUnprovedSource(error),
    ).then(() => {
      gen.closed = true;
      gen.closure.resolve();
      if (profile.current === gen) delete profile.current;
      this.#notify();
    }, (error: unknown) => {
      delete gen.closing;
      this.#notify();
      throw error;
    });
    gen.closing = closing;
    this.#notify();
    return closing;
  }

  #start(profile: Profile<TabType>, request: TabRequest<Settings>): Generation<TabType> {
    const browser = Promise.resolve().then(() => this.#options.launch(request.browserMode, request.config, profile.kind));
    const gen: Generation<TabType> = { profile, key: launchKey(request), browser, tabs: new Map(), fingerprints: new Map(), closure: Promise.withResolvers(), active: 0, state: "accepting" };
    profile.current = gen;
    void browser.then(
      value => value.onDisconnect(() => { void this.#stop(gen).catch(error => this.#options.onFault?.(error)); }),
      () => this.#stop(gen),
    ).catch(error => this.#options.onFault?.(error));
    return gen;
  }

  #free(gen: Generation<TabType>, slot: TabSlot<TabType>): void {
    const { profile } = gen;
    delete slot.owner;
    delete slot.retiring;
    gen.active -= 1;
    this.#notify();
    if (gen.active !== 0 || gen.halted === true || profile.current !== gen) return;
    profile.idle = this.#options.scheduler.schedule(this.#options.clock.monotonicMs() + IDLE_MS, () => {
      if (profile.current === gen && gen.active === 0) void this.#stop(gen).catch(error => this.#options.onFault?.(error));
    });
  }

  #chooseProfile(request: TabRequest<Settings>): Profile<TabType> {
    const { shared, "ucpath-overflow": overflow } = this.#profiles;
    if (request.system !== "ucpath" || this.#options.secondUcpathProfile !== true) return shared;
    const sharedOwner = ucpathOwner(shared), overflowOwner = ucpathOwner(overflow);
    if (sharedOwner === request.owner || overflowOwner === request.owner) {
      throw new Error("Shared browser tab waits on the requesting worker's own attachment");
    }
    if (request.profile !== undefined) return this.#profiles[request.profile];
    if (sharedOwner === undefined || shared.current?.halted === true || overflowOwner !== undefined
      || overflow.resetting !== undefined || overflow.current?.halted === true) return shared;
    return overflow;
  }

  async #reserve(request: TabRequest<Settings>): Promise<Readonly<{ gen: Generation<TabType>; slot: TabSlot<TabType> }>> {
    for (;;) {
      request.signal.throwIfAborted();
      if (this.#stopped) throw new Error("Shared browser host is stopped");
      const profile = this.#chooseProfile(request);
      if (profile.resetting) { await this.#wait(request.signal); continue; }
      const gen = profile.current ?? this.#start(profile, request);
      if (gen.halted === true) { await this.#stop(gen); continue; }
      const slots = gen.tabs.get(request.system) ?? [];
      const slot = freeSlot(gen, request, slots);
      if (slot === undefined) {
        if (gen.state === "retired" && gen.active === 0) await this.#stop(gen);
        else await this.#queue(gen, request, slots);
        continue;
      }
      if (!slots.includes(slot)) gen.tabs.set(request.system, [...slots, slot]);
      gen.fingerprints.set(request.system, request.fingerprint);
      slot.owner = request.owner;
      gen.active += 1;
      profile.idle?.cancel();
      return { gen, slot };
    }
  }

  #queue(gen: Generation<TabType>, request: TabRequest<Settings>, slots: readonly TabSlot<TabType>[]): Promise<void> {
    const blockers = gen.state === "retired" ? [...gen.tabs.values()].flat() : slots;
    if (blockers.some(slot => slot.owner === request.owner)) throw new Error("Shared browser tab waits on the requesting worker's own attachment");
    request.waiting?.();
    return this.#wait(request.signal, Math.max(1, Math.min(WAIT_HEARTBEAT_MS, Math.floor(request.acquireMs / 2))));
  }

  async acquire(request: TabRequest<Settings>, capture?: (lease: BrowserTabLease) => void) {
    const { gen, slot } = await this.#reserve(request);
    const opening = this.#openTab(gen, slot, request.signal);
    const lease = tabLease(gen, slot, opening, {
      stop: recover => this.#stop(gen, recover), free: () => this.#free(gen, slot), closeTab: (page, main) => this.#closeTab(page, main),
    });
    capture?.(lease);
    try {
      const tab = await withinDeadline(this.#options, { work: opening, signal: request.signal, deadlineMs: request.acquireMs,
        failure: () => new Error("Shared browser tab opening exceeded its deadline") });
      request.signal.throwIfAborted();
      lease.assertCurrent();
      return Object.freeze({ ...lease, tab });
    } catch (error) {
      if (!request.signal.aborted) gen.state = "retired";
      if (capture === undefined) {
        const cleanup = lease.release({ closeTab: true });
        if (request.signal.aborted) void cleanup.catch(error => this.#options.onFault?.(error));
        else await cleanup;
      }
      throw error;
    }
  }

  async #openTab(gen: Generation<TabType>, slot: TabSlot<TabType>, signal: AbortSignal): Promise<TabType> {
    const browser = await gen.browser;
    signal.throwIfAborted();
    if (gen.halted === true) throw new Error("Shared browser disconnected");
    if (slot.tab !== undefined && !slot.tab.isClosed()) return slot.tab;
    const capture = (page: TabType) => { if (gen.halted !== true) slot.tab = page; };
    const page = await browser.openTab(capture);
    capture(page);
    return page;
  }

  async #closeTab(page: TabType, closeMain: boolean): Promise<void> {
    if (this.#options.closeTab !== undefined) await this.#options.closeTab(page, closeMain);
    else if (closeMain && !page.isClosed()) await page.close({ runBeforeUnload: false });
    if (closeMain && !page.isClosed()) throw new Error("Shared browser tab closure is unproved");
  }

  discard(discardProfile: () => Promise<void>, kind: BrowserHostProfile = "shared"): Promise<void> {
    const profile = this.#profiles[kind];
    if (this.#stopped || profile.resetting !== undefined) throw new Error("Shared browser profile is in use");
    const gen = profile.current;
    if (gen !== undefined && gen.active !== 0 && gen.halted !== true) return gen.browser.then(browser => browser.clearDuoState());
    return profile.resetting = Promise.resolve().then(async () => {
      if (profile.current !== undefined) await this.#stop(profile.current);
      await discardProfile();
    }).finally(() => { delete profile.resetting; this.#notify(); });
  }

  async close(): Promise<void> {
    this.#stopped = true;
    this.#notify();
    const results = await Promise.allSettled(Object.values(this.#profiles).map(async profile => {
      await profile.resetting;
      if (profile.current !== undefined) await this.#stop(profile.current);
    }));
    const failures: unknown[] = [];
    for (const result of results) if (result.status === "rejected") { const reason: unknown = result.reason; failures.push(reason); }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Workflow browser closure failed");
  }
}

function tabLease<TabType extends Tab>(gen: Generation<TabType>, slot: TabSlot<TabType>, opening: Promise<TabType>,
  actions: Readonly<{ stop(recover?: true): Promise<void>; free(): void; closeTab(tab: TabType, main: boolean): Promise<void> }>): BrowserTabLease {
  let releasing: Promise<void> | undefined, freed = false;
  const finish = () => { if (!freed) { freed = true; actions.free(); } };
  return Object.freeze({
    profile: gen.profile.kind,
    nativeClosed: gen.closure.promise,
    assertCurrent() {
      if (freed || slot.retiring === true || gen.profile.current !== gen || gen.halted === true || slot.tab?.isClosed() !== false) {
        throw new Error("Shared browser tab attachment is no longer current");
      }
    },
    async recover() {
      if (freed || gen.closed === true) return;
      gen.state = "retired";
      slot.retiring = true;
      if (liveSibling(gen, slot)) throw new BrowserSessionClosureUnprovedError([], "Finish or stop the other workers using this browser, then retry");
      await actions.stop(true);
    },
    release(input) {
      if (freed || gen.closed === true) { finish(); return Promise.resolve(); }
      slot.retiring = true;
      return releasing ??= Promise.resolve().then(async () => {
        if (input.browserLost !== true && gen.halted !== true) {
          await opening.then(() => undefined, (error: unknown) => error instanceof UncertainHostedBrowserLaunch ? actions.stop(true) : refuseUnprovedSource(error));
          if (gen.halted !== true && slot.tab !== undefined) await actions.closeTab(slot.tab, input.closeTab);
        }
        if (input.browserLost === true || gen.halted === true || gen.state === "retired" && gen.active === 1) await actions.stop();
        finish();
      }).then(undefined, (error: unknown) => { releasing = undefined; throw error; });
    },
  });
}

function liveSibling<TabType extends Tab>(gen: Generation<TabType>, lease: TabSlot<TabType>): boolean {
  return gen.halted !== true && [...gen.tabs.values()].some(slots => slots.some(slot => slot !== lease && slot.owner !== undefined && slot.retiring !== true));
}

export function refuseUnprovedSource(error: unknown): undefined {
  if (hasUnprovedSourceClosure(error)) throw error;
  return undefined;
}

export class CloseProofDeadline extends BrowserSessionClosureUnprovedError {}
export function withinCloseProof(options: Readonly<{ clock: Clock; scheduler: BrowserDeadlineScheduler; config: { browser: { closeProofMs: number } } }>,
  work: Promise<void>): Promise<void> {
  return withinDeadline(options, { work, deadlineMs: options.config.browser.closeProofMs,
    failure: () => new CloseProofDeadline([], "Shared browser tab close proof exceeded its deadline") });
}

export async function withinDeadline<Value>(options: Readonly<{ clock: Clock; scheduler: BrowserDeadlineScheduler }>, input: Readonly<{
  work: Promise<Value>; deadlineMs: number; signal?: AbortSignal; failure(): Error;
}>): Promise<Value> {
  const { signal } = input;
  const refused = Promise.withResolvers<never>();
  const abort = () => {
    const reason: unknown = signal?.reason;
    refused.reject(reason instanceof Error && reason.name !== "AbortError" ? reason : new Error("Shared browser attachment was cancelled", { cause: reason }));
  };
  const timer = options.scheduler.schedule(options.clock.monotonicMs() + input.deadlineMs, () => { refused.reject(input.failure()); });
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted === true) abort();
  try { return await Promise.race([input.work, refused.promise]); }
  finally { timer.cancel(); signal?.removeEventListener("abort", abort); }
}

function ucpathOwner(profile: Profile<Tab>): string | undefined {
  return profile.current?.tabs.get("ucpath")?.[0]?.owner;
}

function freeSlot<TabType extends Tab>(gen: Generation<TabType>, request: TabRequest, slots: readonly TabSlot<TabType>[]): TabSlot<TabType> | undefined {
  const known = gen.fingerprints.get(request.system);
  if (gen.key !== launchKey(request) || (known !== undefined && known !== request.fingerprint)) gen.state = "retired";
  if (gen.state === "retired") return undefined;
  return slots.find(candidate => candidate.owner === undefined) ?? (request.system === "ucpath" && slots.length > 0 ? undefined : {});
}

export function createSharedBrowserHost<TabType extends Tab, Settings extends LaunchSettings = LaunchSettings>(options: Options<TabType, Settings>) {
  return new SharedBrowserHost(options);
}
