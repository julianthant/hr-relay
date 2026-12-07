import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { BrowserDeadlineScheduler } from "./native-browser.js";

const IDLE_MS = 300_000;
const WAIT_HEARTBEAT_MS = 5_000;

export type BrowserHostProfile = "shared" | "ucpath-overflow";

interface Tab {
  isClosed(): boolean;
  close(options: { runBeforeUnload: false }): Promise<void>;
}

interface HostedBrowser<TabType extends Tab> {
  openTab(): Promise<TabType>;
  clearDuoState(): Promise<void>;
  close(): Promise<void>;
  onDisconnect(callback: () => void): void;
}

interface TabSlot<TabType extends Tab> {
  tab?: TabType;
  owner?: string;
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
  active: number;
  state: "accepting" | "retired";
  closing?: Promise<void>;
  halted?: true;
}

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

  #stop(gen: Generation<TabType>): Promise<void> {
    if (gen.closing !== undefined) return gen.closing;
    const { profile } = gen;
    profile.idle?.cancel();
    gen.halted = true;
    const closing = gen.browser.then(
      browser => browser.close(),
      () => undefined,
    ).then(() => {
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
    const gen: Generation<TabType> = { profile, key: launchKey(request), browser, tabs: new Map(), fingerprints: new Map(), active: 0, state: "accepting" };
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
    gen.active -= 1;
    this.#notify();
    if (gen.active !== 0 || gen.halted === true || profile.current !== gen) return;
    if (gen.state === "retired") { void this.#stop(gen).catch(error => this.#options.onFault?.(error)); return; }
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

  async acquire(request: TabRequest<Settings>) {
    const { gen, slot } = await this.#reserve(request);
    let page: TabType;
    try {
      const browser = await gen.browser;
      request.signal.throwIfAborted();
      if (gen.halted === true) throw new Error("Shared browser disconnected");
      if (slot.tab === undefined || slot.tab.isClosed()) slot.tab = await this.#openTab(gen, browser, request.signal);
      page = slot.tab;
      request.signal.throwIfAborted();
      if (gen.halted === true) throw new Error("Shared browser disconnected");
    } catch (error) {
      if (!request.signal.aborted) gen.state = "retired";
      this.#free(gen, slot);
      throw error;
    }
    let releasing: Promise<void> | undefined, retiring = false;
    const assertCurrent = (): void => {
      if (retiring || gen.profile.current !== gen || gen.halted === true || page.isClosed()) {
        throw new Error("Shared browser tab attachment is no longer current");
      }
    };
    const release = (input: Readonly<{ closeTab: boolean; browserLost?: boolean }>): Promise<void> => {
      retiring = true;
      return releasing ??= Promise.resolve().then(async () => {
        if (input.browserLost === true || gen.halted === true) await this.#stop(gen);
        else await this.#closeTab(page, input.closeTab);
        this.#free(gen, slot);
      }).then(undefined, (error: unknown) => { releasing = undefined; throw error; });
    };
    return Object.freeze({ tab: page, profile: gen.profile.kind, assertCurrent, release });
  }

  #openTab(gen: Generation<TabType>, browser: HostedBrowser<TabType>, signal: AbortSignal): Promise<TabType> {
    signal.throwIfAborted();
    const opening = browser.openTab();
    return new Promise<TabType>((resolve, reject) => {
      const abort = () => {
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : new Error("Shared browser tab open was cancelled", { cause: reason }));
        void opening.then(page => gen.halted === true ? undefined : this.#closeTab(page, true))
          .catch((error: unknown) => { if (gen.halted !== true) { gen.state = "retired"; this.#options.onFault?.(error); } });
      };
      signal.addEventListener("abort", abort, { once: true });
      opening.then(page => { signal.removeEventListener("abort", abort); resolve(page); },
        (error: unknown) => { signal.removeEventListener("abort", abort); reject(error instanceof Error ? error : new Error("Shared browser tab open failed", { cause: error })); });
    });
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
