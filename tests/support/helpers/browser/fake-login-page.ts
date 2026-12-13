import { classify } from "./fake-login-selectors.js";
import type { Page } from "playwright";

export type FakeElementName =
  | "sso-submit" | "sso-username" | "sso-password" | "campus-link"
  | "portal-login" | "login-type-select" | "peoplesoft-signon" | "communities-login"
  | "kuali-app-chrome" | "stale-request" | "duo-refusal" | "training-reminder"
  | "i9-launch" | "i9-campus" | "i9-campus-select" | "i9-search-options"
  | "i9-training-dismiss" | "i9-training-confirm";

const ABSENT_UNLESS_SCRIPTED: ReadonlySet<FakeElementName> = new Set<FakeElementName>(["duo-refusal", "stale-request", "training-reminder"]);

export const NEVER_SETTLES = "fake:never-settles";

export interface FakeElementScript {
  readonly count?: number;
  readonly failWith?: string;
  readonly value?: string;
  readonly valueAfterSelect?: string;
  readonly navigatesTo?: string;
  readonly rendersAfterWait?: boolean;
}

export interface FakeCookie {
  readonly name: string;
  readonly domain: string;
  readonly value: string;
}

export interface FakePageScript {
  readonly url: string;
  readonly elements?: Partial<Record<FakeElementName, FakeElementScript>>;

  readonly elementsByUrl?: Readonly<Record<string, Partial<Record<FakeElementName, FakeElementScript>>>>;
  readonly navigation?: Readonly<Record<string, string>>;
  readonly navigationFailures?: Readonly<Record<string, Readonly<{ message: string; landedAt: string }>>>;
  readonly settlesTo?: readonly (string | undefined)[];
  readonly cookies?: readonly FakeCookie[];
  readonly cookiesByUrl?: Readonly<Record<string, readonly FakeCookie[]>>;
  readonly cookieStoreFailsWith?: string;
}

export interface FakePageHarness {
  readonly page: Page;
  readonly url: () => string;
  readonly actions: () => readonly string[];
  readonly filled: () => readonly string[];
}

export function createFakeSsoNetwork() {
  type Paused = { frameId: string; requestId: string; request: { method: string; url: string } };
  let paused: ((event: Paused) => void) | undefined;
  return {
    newCDPSession: async () => ({
      on(_event: "Fetch.requestPaused", listener: (event: Paused) => void) { paused = listener; },
      send: async (method: string) => method === "Page.getFrameTree" ? { frameTree: { frame: { id: "main" } } } : {},
      async detach() { paused = undefined; },
    }),
    post(url: string) { paused?.({ frameId: "main", requestId: "fixture", request: { method: "POST", url } }); },
  };
}

function loginState(script: FakePageScript) {
  const network = createFakeSsoNetwork();
  let current = script.url;
  const actions: string[] = [];
  const filled: string[] = [];
  const settlements = [...(script.settlesTo ?? [])];
  const selected = new Set<FakeElementName>();
  const rendered = new Set<FakeElementName>();
  const makeLocator = (name: FakeElementName | undefined): Record<string, unknown> => loginLocator(state, name);
  const mainFrame = {
    url: () => current,
    getByText: (text: string | RegExp) => makeLocator(classify("text", String(text))),
  };
  let navigationGeneration = 0;
  const navigationListeners = new Set<(source: string, method: string) => void>();
  const frameObservers = new Set<(frame: typeof mainFrame) => void>();
  const navigate = (url: string, method = "GET"): void => {
    const source = current;
    if (method === "POST") network.post(source);
    current = url;
    navigationGeneration += 1;
    for (const listener of navigationListeners) listener(source, method);
    for (const observe of frameObservers) observe(mainFrame);
  };

  const scriptFor = (name: FakeElementName): FakeElementScript =>
    script.elementsByUrl?.[current]?.[name]
    ?? script.elements?.[name]
    ?? (ABSENT_UNLESS_SCRIPTED.has(name) ? { count: 0 } : {});
  const state = { network, script, actions, filled, settlements, selected, rendered, mainFrame, frameObservers,
    navigate, navigationListeners, scriptFor, makeLocator,
    get current() { return current; }, set current(url: string) { current = url; },
    get navigationGeneration() { return navigationGeneration; },
  };
  return state;
}

type LoginState = ReturnType<typeof loginState>;

function loginHandle(state: LoginState, name: FakeElementName | undefined, locator: Record<string, unknown>) {
  const generation = state.navigationGeneration;
  return {
    isVisible: async () => (locator.isVisible as () => Promise<boolean>)(),
    isEditable: async () => name === "sso-username" || name === "sso-password",
    isEnabled: async () => name === "sso-submit",
    evaluateHandle: async () => ({ dispose: async () => undefined }),
    evaluate: async (_fn: unknown, input: {
      action: { kind: "arm" | "check-worker" | "prove" | "submit" } | { kind: "username" | "password"; value: string };
      password: { fill: (value: string) => Promise<void> }; button: { click: () => Promise<void> };
    }) => {
      if (name !== "sso-username" || generation !== state.navigationGeneration) return false;
      const action = input.action;
      if (action.kind === "prove") return state.current;
      if (action.kind === "username") await (locator.fill as (value: string) => Promise<void>)(action.value);
      if (action.kind === "password") await input.password.fill(action.value);
      if (action.kind === "submit") {
        const destination = state.current;
        await input.button.click();
        return destination;
      }
      return true;
    },
    fill: async (value: string) => {
      if (generation !== state.navigationGeneration) throw new Error("fake page: original element detached");
      await (locator.fill as (value: string) => Promise<void>)(value);
    },
    click: async (options: unknown) => {
      if (generation !== state.navigationGeneration) throw new Error("fake page: original element detached");
      await (locator.click as (options: unknown) => Promise<void>)(options);
    },
    dispose: async () => undefined,
  };
}

function loginLocator(state: LoginState, name: FakeElementName | undefined): Record<string, unknown> {
  const { scriptFor, rendered } = state;
    const locator: Record<string, unknown> = {
      first: () => locator,
      filter: () => locator,
      evaluateAll: async (_fn: unknown, expectedUrl: string) =>
        expectedUrl === state.current && name === "duo-refusal" && (scriptFor(name).count ?? 1) > 0,
      elementHandle: async () => loginHandle(state, name, locator),
      or: (other: Record<string, unknown>) => (name === undefined ? other : locator),
      count: async () => {
        if (name === undefined) return 0;
        const element = scriptFor(name);
        if (element.rendersAfterWait === true && !rendered.has(name)) return 0;
        return element.count ?? 1;
      },
      isVisible: async () => {
        if (name === undefined) return false;
        const element = scriptFor(name);
        if (element.failWith !== undefined) throw new Error(element.failWith);
        return (element.count ?? 1) > 0;
      },
      waitFor: async () => {
        if (name === undefined) throw new Error("fake page: waitFor on an unclassified locator");
        const element = scriptFor(name);
        if ((element.count ?? 1) === 0) throw new Error(`fake page: ${name} never appeared`);
        if (element.failWith !== undefined) throw new Error(element.failWith);
        rendered.add(name);
      },
      ...loginActions(state, name),
    };
    return locator;
}

function loginActions(state: LoginState, name: FakeElementName | undefined) {
  const { scriptFor, filled, actions, selected, navigate } = state;
  return {
      fill: async (value: string) => {
        if (name === undefined) throw new Error("fake page: fill on an unclassified locator");
        const element = scriptFor(name);
        if ((element.count ?? 1) === 0 || element.failWith !== undefined) {
          throw new Error(element.failWith ?? `fake page: ${name} is absent`);
        }
        filled.push(`${name}=${value}`);
      },
      click: async () => {
        if (name === undefined) throw new Error("fake page: click on an unclassified locator");
        const element = scriptFor(name);
        if ((element.count ?? 1) === 0 || element.failWith !== undefined) {
          throw new Error(element.failWith ?? `fake page: ${name} is absent`);
        }
        actions.push(`click:${name}`);
        if (name === "sso-submit") navigate(element.navigatesTo ?? state.current, "POST");
        else if (element.navigatesTo !== undefined) navigate(element.navigatesTo);
      },
      inputValue: async () => {
        if (name === undefined) throw new Error("fake page: inputValue on an unclassified locator");
        const element = scriptFor(name);
        if (element.failWith !== undefined) throw new Error(element.failWith);
        if (selected.has(name)) return element.valueAfterSelect ?? element.value ?? "";
        return element.value ?? "";
      },
      selectOption: async () => {
        if (name === undefined) throw new Error("fake page: selectOption on an unclassified locator");
        const element = scriptFor(name);
        if (element.failWith !== undefined) throw new Error(element.failWith);
        actions.push(`select:${name}`);
        selected.add(name);
        return [];
      },
  };
}

function navigationEvents(state: LoginState) {
  const { frameObservers, mainFrame, navigationListeners } = state;
  return {
    on: (event: string, listener: (frame: typeof mainFrame) => void) => { if (event === "framenavigated") frameObservers.add(listener); },
    off: (event: string, listener: (frame: typeof mainFrame) => void) => { if (event === "framenavigated") frameObservers.delete(listener); },
    waitForNavigation: (options: { timeout: number; signal: AbortSignal }) => new Promise((resolve, reject) => {
      const listener = (source: string, method: string) => {
        cleanup();
        resolve({ request: () => ({ url: () => source, method: () => method, redirectedFrom: () => null }) });
      };
      const cancel = () => { cleanup(); reject(new Error("fake page: navigation did not commit")); };
      const timer = setTimeout(cancel, options.timeout);
      const cleanup = () => {
        clearTimeout(timer);
        navigationListeners.delete(listener);
        options.signal.removeEventListener("abort", cancel);
      };
      navigationListeners.add(listener);
      options.signal.addEventListener("abort", cancel, { once: true });
    }),
    waitForEvent: async (_event: string, options: Readonly<{ predicate: (frame: unknown) => boolean; timeout: number }>) =>
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          navigationListeners.delete(listener);
          reject(new Error("fake page: navigation event timed out"));
        }, options.timeout);
        const listener = (): void => {
          if (!options.predicate(mainFrame)) return;
          clearTimeout(timer);
          navigationListeners.delete(listener);
          resolve(mainFrame);
        };
        navigationListeners.add(listener);
      }),
  };
}

export function fakeLoginPage(script: FakePageScript): FakePageHarness {
  const state = loginState(script);
  const { network, mainFrame, makeLocator, actions, filled, settlements, navigate } = state;
  const browserContext = {
    newCDPSession: network.newCDPSession,
    cookies: async (): Promise<readonly FakeCookie[]> => {
      if (script.cookieStoreFailsWith !== undefined) throw new Error(script.cookieStoreFailsWith);
      return [...(script.cookies ?? []), ...(script.cookiesByUrl?.[state.current] ?? [])];
    },
  };

  const page = {
    url: () => state.current,
    mainFrame: () => mainFrame,
    frames: () => [mainFrame],
    ...navigationEvents(state),
    title: async () => "Fixture login page",
    context: () => browserContext,
    goto: async (target: string) => {
      actions.push(`goto:${target}`);
      const failure = script.navigationFailures?.[target];
      if (failure !== undefined) {
        state.current = failure.landedAt;
        throw new Error(failure.message);
      }
      navigate(script.navigation?.[target] ?? target);
      return null;
    },
    waitForURL: async (predicate: (url: URL) => boolean) => {
      const settled = settlements.shift();
      if (settled === NEVER_SETTLES) return await new Promise<void>(() => undefined);
      if (settled === undefined) throw new Error("fake page: waitForURL timed out");
      if (!predicate(new URL(settled))) throw new Error("fake page: waitForURL timed out");
      navigate(settled);
    },
    locator: (selector: string) => makeLocator(classify("locator", selector)),
    getByLabel: (text: string) => makeLocator(classify("label", text)),
    getByText: (text: string | RegExp) => makeLocator(classify("text", String(text))),
    getByRole: (_role: string, options: Readonly<{ name: string | RegExp }>) =>
      makeLocator(classify("role", String(options.name))),
  };

  return {
    page: page as unknown as Page,
    url: () => state.current,
    actions: () => Object.freeze([...actions]),
    filled: () => Object.freeze([...filled]),
  };
}
