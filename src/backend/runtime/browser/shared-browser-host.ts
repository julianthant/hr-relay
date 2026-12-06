import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { BrowserDeadlineScheduler } from "./native-browser.js";

const IDLE_MS = 300_000;

interface Tab {
  isClosed(): boolean;
  close(options: { runBeforeUnload: false }): Promise<void>;
}

interface HostedBrowser<TabType extends Tab> {
  openTab(): Promise<TabType>;
  close(): Promise<void>;
  onDisconnect(callback: () => void): void;
}

interface TabSlot<TabType extends Tab> {
  tab?: Readonly<{ page: TabType; fingerprint: string }>;
  attached: boolean;
}

interface Generation<TabType extends Tab> {
  readonly key: string;
  readonly browser: Promise<HostedBrowser<TabType>>;
  readonly tabs: Map<BrowserSystemId, TabSlot<TabType>>;
  active: number;
  closing?: Promise<void>;
}

/** The launch-relevant part of a run's settings. */
type LaunchSettings = Readonly<{ features: Readonly<{ duoWebAuthn: boolean }>; paths: Readonly<{ duoExtensionDir: string }> }>;

interface TabRequest<Settings extends LaunchSettings = LaunchSettings> {
  readonly system: BrowserSystemId;
  readonly fingerprint: string;
  readonly browserMode: BrowserPresentationMode;
  /** The requesting run's settings; a request whose launch settings differ waits for a relaunch. */
  readonly config: Settings;
  readonly signal: AbortSignal;
}

const launchKey = (request: TabRequest): string => JSON.stringify([request.browserMode, request.config.features.duoWebAuthn, request.config.paths.duoExtensionDir]);

interface Options<TabType extends Tab, Settings extends LaunchSettings> {
  readonly clock: Clock;
  readonly scheduler: BrowserDeadlineScheduler;
  launch(mode: BrowserPresentationMode, config: Settings): Promise<HostedBrowser<TabType>>;
  closeTab?(tab: TabType, closeMain: boolean): Promise<void>;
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

  #wait(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const cleanup = () => { this.#waiters.delete(wake); signal.removeEventListener("abort", abort); };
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
    const gen: Generation<TabType> = { key: launchKey(request), browser, tabs: new Map(), active: 0 };
    this.#current = gen;
    void browser.then(
      value => value.onDisconnect(() => { void this.#stop(gen).catch(error => this.#options.onFault?.(error)); }),
      () => this.#stop(gen),
    ).catch(error => this.#options.onFault?.(error));
    return gen;
  }

  #free(gen: Generation<TabType>, slot: TabSlot<TabType>): void {
    slot.attached = false;
    gen.active -= 1;
    this.#notify();
    if (gen.active !== 0 || gen.closing !== undefined || this.#current !== gen) return;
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
      if (gen.key !== launchKey(request)) {
        await (gen.active === 0 ? this.#stop(gen) : this.#wait(request.signal));
        continue;
      }
      const slot = gen.tabs.get(request.system) ?? { attached: false };
      if (slot.attached) { await this.#wait(request.signal); continue; }
      gen.tabs.set(request.system, slot);
      slot.attached = true;
      gen.active += 1;
      this.#idle?.cancel();
      return { gen, slot };
    }
  }

  async acquire(request: TabRequest<Settings>) {
    const { gen, slot } = await this.#reserve(request);
    let page: TabType;
    try {
      const browser = await gen.browser;
      request.signal.throwIfAborted();
      if (gen.closing !== undefined) throw new Error("Shared browser disconnected");
      if (slot.tab !== undefined && slot.tab.fingerprint !== request.fingerprint) await this.#closeTab(slot.tab.page, true);
      if (slot.tab === undefined || slot.tab.page.isClosed()) {
        slot.tab = { page: await this.#openTab(gen, browser, request.signal), fingerprint: request.fingerprint };
      }
      page = slot.tab.page;
      request.signal.throwIfAborted();
      if (gen.closing !== undefined) throw new Error("Shared browser disconnected");
    } catch (error) {
      if (!request.signal.aborted) await this.#stop(gen);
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
          .catch((error: unknown) => { if (gen.closing === undefined) this.#options.onFault?.(error); });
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

  discard(discardProfile: () => Promise<void>): Promise<void> {
    if (this.#stopped || this.#resetting !== undefined || (this.#current?.active ?? 0) !== 0) throw new Error("Shared browser profile is in use");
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

export function createSharedBrowserHost<TabType extends Tab, Settings extends LaunchSettings = LaunchSettings>(options: Options<TabType, Settings>) {
  return new SharedBrowserHost(options);
}
