const DRAFT_KEY = "relay.profile.draft";
const ENDING_KEY = "relay.profile.ending";
const STATE_PATH = "/api/v1/profile/state";

export type BrowserWindow = Window & typeof globalThis;

function store(storage: Storage, key: string, value: string | null): void {
  if (value === null) storage.removeItem(key);
  else storage.setItem(key, value);
}

export class ProfileCredentials {
  private readonly browser: BrowserWindow | undefined;
  private session: string | null;
  private memoryDraft: string | null = null;

  constructor(browser: BrowserWindow | undefined) {
    this.browser = browser;
    this.session = browser?.sessionStorage.getItem(ENDING_KEY) ?? null;
  }

  headers(path: string): Record<string, string> {
    if (path === STATE_PATH) return {};
    const credential = /^\/api\/v1\/profile\/onboarding\//u.test(path) ? this.draft() : this.session;
    return credential === null ? {} : { "x-relay-session": credential };
  }

  stateCredentials() {
    const session = this.session, draft = this.draft();
    const ending = this.browser?.sessionStorage.getItem(ENDING_KEY) ?? null;
    return { session, draft, recoverable: session === null || session === ending, requireBinding: this.browser !== undefined || draft !== null,
      current: () => session === this.session && draft === this.draft()
        && ending === (this.browser?.sessionStorage.getItem(ENDING_KEY) ?? null) };
  }

  invalidate(): void {
    this.session = null;
  }

  activate(session: string): void {
    this.session = session;
    this.browser?.sessionStorage.removeItem(ENDING_KEY);
  }

  saveDraft(value: string | null): void {
    this.memoryDraft = value;
    if (this.browser !== undefined) store(this.browser.sessionStorage, DRAFT_KEY, value);
  }

  clear(): void {
    this.session = null;
    this.browser?.sessionStorage.removeItem(ENDING_KEY);
    this.saveDraft(null);
  }

  beginEnding(): void {
    if (this.session !== null) this.browser?.sessionStorage.setItem(ENDING_KEY, this.session);
  }

  private draft(): string | null {
    return this.browser === undefined ? this.memoryDraft : this.browser.sessionStorage.getItem(DRAFT_KEY);
  }
}
