import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { BrowserDeadlineScheduler } from "./native-browser.js";

const IDLE_MS = 300_000;
/** A request queued behind another worker's attachment reports it at most this far apart, and within half its acquisition budget. */
const WAIT_HEARTBEAT_MS = 5_000;

interface Tab {
  isClosed(): boolean;
  close(options: { runBeforeUnload: false }): Promise<void>;
}

interface HostedBrowser<TabType extends Tab> {
  openTab(): Promise<TabType>;
  /** Removes Duo's cookies from the live profile. */
  clearDuoState(): Promise<void>;
  close(): Promise<void>;
  onDisconnect(callback: () => void): void;
}

interface TabSlot<TabType extends Tab> {
  tab?: TabType;
  /** The attached worker; a slot without one is free. */
  owner?: string;
}

interface Generation<TabType extends Tab> {
  readonly key: string;
  readonly browser: Promise<HostedBrowser<TabType>>;
  readonly tabs: Map<BrowserSystemId, TabSlot<TabType>[]>;
  /** Each system's sign-in fingerprint in this generation's profile. */
  readonly fingerprints: Map<BrowserSystemId, string>;
  active: number;
  /** Hands out no new tab; stops once its attachments drain, so the next launch can reset a changed sign-in. */
  state: "accepting" | "retired";
  closing?: Promise<void>;
}

/** The launch-relevant part of a run's settings. */
type LaunchSettings = Readonly<{ features: Readonly<{ duoWebAuthn: boolean }>; paths: Readonly<{ duoExtensionDir: string }> }>;

interface TabRequest<Settings extends LaunchSettings = LaunchSettings> {
  readonly system: BrowserSystemId;
  readonly fingerprint: string;
  /** The profile-wide sign-in (credentials and Duo identity); every system's tab in a generation shares its SSO cookies. */
  readonly signIn: string;
  /** The requester's acquisition budget, which each wait heartbeat renews. */
  readonly acquireMs: number;
  /** The requesting worker. */
  readonly owner: string;
  /** Called while the request waits behind another worker's attachment. */
  readonly waiting?: () => void;
  readonly browserMode: BrowserPresentationMode;
  /** The requesting run's settings; a request whose launch settings differ waits for a relaunch. */
  readonly config: Settings;
  readonly signal: AbortSignal;
}

const launchKey = (request: TabRequest): string => JSON.stringify([request.browserMode, request.config.features.duoWebAuthn, request.config.paths.duoExtensionDir, request.signIn]);

interface Options<TabType extends Tab, Settings extends LaunchSettings> {
  readonly clock: Clock;
  readonly scheduler: BrowserDeadlineScheduler;
  launch(mode: BrowserPresentationMode, config: Settings): Promise<HostedBrowser<TabType>>;
  closeTab?(tab: TabType, closeMain: boolean): Promise<void>;
  /** Systems with one session per profile; their second request waits for the tab. */
  singleTab?(system: BrowserSystemId): boolean;
  onFault?(error: unknown): void;
}

class SharedBrowserHost<TabType extends Tab, Settings extends LaunchSettings> {
  #current: Generation<TabType> | undefined;
  #stopped = false;
  #resetting: Promise<void> | undefined;
  #idle: ReturnType<BrowserDeadlineScheduler["schedule"]> | undefined;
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
    this.#idle?.cancel();
    gen.closing = gen.browser.then(
      browser => browser.close(),
      // Launch owns its cleanup and reports a held profile when it cannot prove native closure.
      () => undefined,
    ).then(() => {
      if (this.#current === gen) this.#current = undefined;
      this.#notify();
    });
    this.#notify();
    return gen.closing;
  }

  #start(request: TabRequest<Settings>): Generation<TabType> {
    const browser = Promise.resolve().then(() => this.#options.launch(request.browserMode, request.config));
    const gen: Generation<TabType> = { key: launchKey(request), browser, tabs: new Map(), fingerprints: new Map(), active: 0, state: "accepting" };
    this.#current = gen;
    void browser.then(
      value => value.onDisconnect(() => { void this.#stop(gen).catch(error => this.#options.onFault?.(error)); }),
      () => this.#stop(gen),
    ).catch(error => this.#options.onFault?.(error));
    return gen;
  }

  #free(gen: Generation<TabType>, slot: TabSlot<TabType>): void {
    delete slot.owner;
    gen.active -= 1;
    this.#notify();
    if (gen.active !== 0 || gen.closing !== undefined || this.#current !== gen) return;
    if (gen.state === "retired") { void this.#stop(gen).catch(error => this.#options.onFault?.(error)); return; }
    this.#idle = this.#options.scheduler.schedule(this.#options.clock.monotonicMs() + IDLE_MS, () => {
      if (this.#current === gen && gen.active === 0) void this.#stop(gen).catch(error => this.#options.onFault?.(error));
    });
  }

  async #reserve(request: TabRequest<Settings>): Promise<Readonly<{ gen: Generation<TabType>; slot: TabSlot<TabType> }>> {
    for (;;) {
      request.signal.throwIfAborted();
      if (this.#stopped) throw new Error("Shared browser host is stopped");
      if (this.#resetting) { await this.#wait(request.signal); continue; }
      const gen = this.#current ?? this.#start(request);
      if (gen.closing !== undefined) { await gen.closing; continue; }
      const slots = gen.tabs.get(request.system) ?? [];
      const slot = freeSlot(gen, request, slots, this.#options.singleTab?.(request.system) === true);
      if (slot === undefined) {
        if (gen.state === "retired" && gen.active === 0) await this.#stop(gen);
        else await this.#queue(gen, request, slots);
        continue;
      }
      if (!slots.includes(slot)) gen.tabs.set(request.system, [...slots, slot]);
      gen.fingerprints.set(request.system, request.fingerprint);
      slot.owner = request.owner;
      gen.active += 1;
      this.#idle?.cancel();
      return { gen, slot };
    }
  }

  /** Waits only on other workers: a requester that holds what it waits for would never be released. */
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
      if (gen.closing !== undefined) throw new Error("Shared browser disconnected");
      if (slot.tab === undefined || slot.tab.isClosed()) slot.tab = await this.#openTab(gen, browser, request.signal);
      page = slot.tab;
      request.signal.throwIfAborted();
      if (gen.closing !== undefined) throw new Error("Shared browser disconnected");
    } catch (error) {
      // Other workers keep their tabs. A failed open can leave a stray tab, so this generation relaunches once they drain.
      if (!request.signal.aborted) gen.state = "retired";
      this.#free(gen, slot);
      throw error;
    }
    let releasing: Promise<void> | undefined;
    const assertCurrent = (): void => {
      if (releasing !== undefined || this.#current !== gen || gen.closing !== undefined || page.isClosed()) {
        throw new Error("Shared browser tab attachment is no longer current");
      }
    };
    const release = (input: Readonly<{ closeTab: boolean; browserLost?: boolean }>): Promise<void> => {
      return releasing ??= Promise.resolve().then(async () => {
        // A lost Chromium cannot close a tab: its generation stops and the native close proof settles the tab, or holds it.
        if (input.browserLost === true || gen.closing !== undefined) await this.#stop(gen);
        else await this.#closeTab(page, input.closeTab);
        this.#free(gen, slot);
      });
    };
    return Object.freeze({ tab: page, assertCurrent, release });
  }

  /** Settles on abort even when Chromium never answers; a tab that arrives after the abort is closed. */
  #openTab(gen: Generation<TabType>, browser: HostedBrowser<TabType>, signal: AbortSignal): Promise<TabType> {
    signal.throwIfAborted();
    const opening = browser.openTab();
    return new Promise<TabType>((resolve, reject) => {
      const abort = () => {
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : new Error("Shared browser tab open was cancelled", { cause: reason }));
        void opening.then(page => gen.closing === undefined ? this.#closeTab(page, true) : undefined)
          .catch((error: unknown) => { if (gen.closing === undefined) { gen.state = "retired"; this.#options.onFault?.(error); } });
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

  /**
   * Deletes the profile when no tab is attached. Otherwise only Duo's cookies are cleared and the other workers keep their tabs:
   * the recovering worker holds the Duo ceremony lease, so no attached tab is inside a Duo ceremony.
   */
  discard(discardProfile: () => Promise<void>): Promise<void> {
    if (this.#stopped || this.#resetting !== undefined) throw new Error("Shared browser profile is in use");
    const gen = this.#current;
    if (gen !== undefined && gen.active !== 0 && gen.closing === undefined) return gen.browser.then(browser => browser.clearDuoState());
    return this.#resetting = Promise.resolve().then(async () => {
      if (this.#current !== undefined) await this.#stop(this.#current);
      await discardProfile();
    }).finally(() => { this.#resetting = undefined; this.#notify(); });
  }

  async close(): Promise<void> {
    this.#stopped = true;
    this.#notify();
    await this.#resetting;
    if (this.#current !== undefined) await this.#stop(this.#current);
  }
}

/** Marks the generation retired when the request's launch settings, profile sign-in or system sign-in differ from it; a retired generation grants nothing. */
function freeSlot<TabType extends Tab>(gen: Generation<TabType>, request: TabRequest, slots: readonly TabSlot<TabType>[], singleTab: boolean): TabSlot<TabType> | undefined {
  const known = gen.fingerprints.get(request.system);
  // A changed sign-in (credentials, Duo identity or system address) shares no cookies with the old one.
  if (gen.key !== launchKey(request) || (known !== undefined && known !== request.fingerprint)) gen.state = "retired";
  if (gen.state === "retired") return undefined;
  return slots.find(candidate => candidate.owner === undefined) ?? (singleTab && slots.length > 0 ? undefined : {});
}

export function createSharedBrowserHost<TabType extends Tab, Settings extends LaunchSettings = LaunchSettings>(options: Options<TabType, Settings>) {
  return new SharedBrowserHost(options);
}
