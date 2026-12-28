import { PROFILE_ONBOARDING_STATE, type PublicProfileState } from "../../models/profiles/public-profile.js";
import { createShellQueries } from "./queries/shell-queries.js";
import { readWithDeadline } from "./read-deadline.js";
import { schemaError } from "./errors.js";
import { ProfileCredentials, type BrowserWindow } from "./profile-credentials.js";
import { DELETE_PROFILE_ACCOUNT_PATH, isFinalSignedOut, parseProfileState, posted } from "./profile-wire.js";
import type { DashboardTransport } from "./transport.js";

type ProfileAuthority = Readonly<Pick<Extract<PublicProfileState, { state: "active" }>, "profileId" | "epoch"> & { sample?: true }>;
type Activation = { pending: boolean; erasing?: boolean };
type ActivationReply = Readonly<{ path: string; request: Activation; state: PublicProfileState; headers: Headers }>;

const statePath = "/api/v1/profile/state";

function bindOpening(credentials: ProfileCredentials, headers: Headers, required: boolean): void {
  const session = headers.get("x-relay-session");
  if (!required && session === null) return;
  if (!session?.trim()) throw schemaError(statePath, "missing profile credential");
  credentials.activate(session);
}

function headerlessOpening(saved: ReturnType<ProfileCredentials["stateCredentials"]>, headers: Headers): boolean {
  return saved.session === null && saved.draft === null && saved.requireBinding
    && !headers.has("x-relay-session") && !headers.has("x-relay-resume");
}

async function assertSampleEnvironment(transport: DashboardTransport, signal?: AbortSignal): Promise<void> {
  const environment = await readWithDeadline(signal => createShellQueries(transport).environment(signal), "DASHBOARD_READ_FAILED", undefined, signal)
    .catch((error: unknown) => { throw schemaError(statePath, error); });
  if (!("scenario" in environment) || "interactive" in environment) throw schemaError(statePath, "missing profile credential");
}

async function readOpening(transport: DashboardTransport, saved: ReturnType<ProfileCredentials["stateCredentials"]>, valid: () => boolean, signal?: AbortSignal) {
  const readState = async (credential: string | null) => {
    signal?.throwIfAborted();
    const headers: Record<string, string> = credential === null ? {} : { "x-relay-session": credential };
    const response = await transport.requestJsonResponse(statePath, { headers, signal: signal ?? null });
    signal?.throwIfAborted();
    const state = parseProfileState(response.body);
    if (state.state === "active" && response.status !== 200) throw schemaError(statePath, "unexpected profile status");
    return { response, state };
  };
  const rejected = ({ response, state }: Awaited<ReturnType<typeof readState>>) =>
    response.status === 200 && isFinalSignedOut(state) && valid();
  let credential = saved.session ?? saved.draft;
  let reply = await readState(credential);
  if (credential !== null && saved.recoverable && rejected(reply)) {
    credential = saved.session === null ? null : saved.draft;
    reply = await readState(credential);
    if (credential !== null && rejected(reply)) {
      credential = null;
      reply = await readState(null);
    }
  }
  return { credential, reply };
}

const staleSession = (): PublicProfileState => ({ state: "refused", code: "PROFILE_SESSION_STALE" });

export class ProfileSession {
  protected readonly credentials: ProfileCredentials;
  private readonly listeners = new Set<Readonly<{ listener: () => void }>>();
  private authority: ProfileAuthority | undefined;
  private activation: Activation = { pending: false };

  constructor(browser: BrowserWindow | undefined) {
    this.credentials = new ProfileCredentials(browser);
  }

  current(): ProfileAuthority | undefined {
    return this.authority?.sample ? undefined : this.authority;
  }

  duoKeysReadOwner(): ProfileAuthority | undefined {
    return this.authority;
  }

  headers(path: string): Record<string, string> {
    return this.credentials.headers(path);
  }

  captureStale(): () => void {
    const dispatched = this.authority, recipients = [...this.listeners];
    return () => {
      if (dispatched !== this.authority) return;
      if (this.activation.erasing && dispatched === undefined) return;
      this.authority = undefined;
      this.credentials.invalidate();
      for (const recipient of recipients) if (this.listeners.has(recipient)) recipient.listener();
    };
  }

  subscribeStale(listener: () => void): () => void {
    const recipient = { listener };
    this.listeners.add(recipient);
    return () => { this.listeners.delete(recipient); };
  }

  captureOwner(): () => boolean {
    const owner = this.authority, dispatched = this.activation;
    return () => owner === this.authority && dispatched === this.activation;
  }

  async read(transport: DashboardTransport, signal?: AbortSignal): Promise<PublicProfileState> {
    if (this.activation.erasing) return staleSession();
    const dispatched = this.authority, requested = this.activation;
    const current = () => dispatched === this.authority && requested === this.activation && !requested.pending;
    const saved = this.credentials.stateCredentials();
    const pendingRead = () => requested.pending && saved.current() && requested === this.activation;
    const valid = () => current() && saved.current();
    const { credential, reply } = await readOpening(transport, saved, valid, signal);
    signal?.throwIfAborted();
    const { response, state } = reply;
    if (!valid()) return pendingRead() ? state : staleSession();
    if (state.state === "active") {
      if (headerlessOpening(saved, response.headers)) {
        await assertSampleEnvironment(transport, signal);
        signal?.throwIfAborted();
        if (!valid()) return staleSession();
        this.observe(state, true);
        return state;
      }
      bindOpening(this.credentials, response.headers, credential !== saved.session || saved.session === null && saved.requireBinding);
      if (credential === null) this.credentials.saveDraft(null);
    } else if (state.state === PROFILE_ONBOARDING_STATE) this.credentials.invalidate();
    this.observe(state);
    return state;
  }

  async activate(transport: DashboardTransport, path: string, init: RequestInit): Promise<PublicProfileState> {
    const request: Activation = { pending: true, erasing: path === DELETE_PROFILE_ACCOUNT_PATH };
    this.activation = request;
    try {
      const response = await transport.requestJsonResponse(path, init);
      const state = parseProfileState(response.body);
      if (!response.ok && (state.state === "active" || state.state === "signed-out")) throw schemaError(path, "unexpected profile status");
      if (request.erasing && isFinalSignedOut(state) && response.status !== 200) throw schemaError(path, "unexpected profile status");
      return this.accept({ path, request, state, headers: response.headers });
    } finally { request.pending = false; }
  }

  end(transport: DashboardTransport, path: string, body: unknown): Promise<PublicProfileState> {
    this.credentials.beginEnding();
    this.authority = undefined;
    return this.activate(transport, path, posted(body));
  }

  private observe(state: PublicProfileState, sample = false): void {
    if (state.state !== "active") this.authority = undefined;
    else if (state.profileId !== this.authority?.profileId || state.epoch !== this.authority.epoch || sample !== (this.authority.sample === true)) {
      this.authority = { profileId: state.profileId, epoch: state.epoch, ...(sample ? { sample: true } : {}) };
    }
  }

  private accept({ path, request, state, headers }: ActivationReply): PublicProfileState {
    if (this.activation !== request) return staleSession();
    if (isFinalSignedOut(state)) {
      this.credentials.clear();
      this.authority = undefined;
      if (request.erasing) this.activation = { pending: false };
      return state;
    }
    if (request.erasing) return state;
    const next = headers.get("x-relay-session");
    if (state.state === "active") {
      if (!next) throw schemaError(path, "missing profile credential");
      this.credentials.activate(next);
      if (path === "/api/v1/profile/onboarding/complete") this.credentials.saveDraft(null);
      this.authority = { profileId: state.profileId, epoch: state.epoch };
    } else if (state.state === PROFILE_ONBOARDING_STATE) {
      if (!next) throw schemaError(path, "missing onboarding credential");
      this.credentials.saveDraft(next);
    }
    return state;
  }
}
