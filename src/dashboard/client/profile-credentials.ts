const RESUME_KEY = "relay.profile.resume";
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
  private memoryProof: string | null = null;
  private memoryDraft: string | null = null;

  constructor(browser: BrowserWindow | undefined) {
    this.browser = browser;
    this.session = browser?.sessionStorage.getItem(ENDING_KEY) ?? null;
  }

  resumeProof(): string | null {
    return this.browser === undefined ? this.memoryProof : this.browser.localStorage.getItem(RESUME_KEY);
  }

  headers(path: string): Record<string, string> {
    if (path === STATE_PATH) return {};
    const credential = /^\/api\/v1\/profile\/onboarding\//u.test(path) ? this.draft() : this.session;
    return credential === null ? {} : { "x-relay-session": credential };
  }

  stateCredentials() {
    const session = this.session, draft = this.draft(), proof = this.resumeProof();
    const ending = this.browser?.sessionStorage.getItem(ENDING_KEY) ?? null;
    return { session, draft, recoverable: session === null || session === ending, requireBinding: this.browser !== undefined || draft !== null,
      current: () => session === this.session && draft === this.draft() && proof === this.resumeProof()
        && ending === (this.browser?.sessionStorage.getItem(ENDING_KEY) ?? null) };
  }

  invalidate(): void {
    this.session = null;
  }

  activate(session: string, proof: string): void {
    this.saveProof(proof);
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
    this.saveProof(null);
  }

  beginEnding(): void {
    if (this.session !== null) this.browser?.sessionStorage.setItem(ENDING_KEY, this.session);
  }

  async withProofLock<T>(run: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.browser === undefined) return run();
    const { locks } = this.browser.navigator;
    return await (signal === undefined ? locks.request(RESUME_KEY, run) : locks.request(RESUME_KEY, { signal }, run));
  }

  private draft(): string | null {
    return this.browser === undefined ? this.memoryDraft : this.browser.sessionStorage.getItem(DRAFT_KEY);
  }

  private saveProof(value: string | null): void {
    this.memoryProof = value;
    if (this.browser !== undefined) store(this.browser.localStorage, RESUME_KEY, value);
  }
}
