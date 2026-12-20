import { PROFILE_ONBOARDING_STATE, type PublicProfileState } from "../../models/profiles/public-profile.js";
import { schemaError } from "./errors.js";
import { ProfileCredentials, type BrowserWindow } from "./profile-credentials.js";
import { parseProfileState, posted } from "./profile-wire.js";
import type { DashboardTransport } from "./transport.js";

type ProfileAuthority = Readonly<Pick<Extract<PublicProfileState, { state: "active" }>, "profileId" | "epoch">>;
type Activation = { pending: boolean };
type ActivationReply = Readonly<{ path: string; request: Activation; predecessor: string | null; state: PublicProfileState; headers: Headers }>;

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
    return this.authority;
  }

  headers(path: string): Record<string, string> {
    return this.credentials.headers(path);
  }

  captureStale(): () => void {
    const dispatched = this.authority, recipients = [...this.listeners];
    return () => {
      if (dispatched !== this.authority) return;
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
    const owner = this.authority, proof = this.credentials.resumeProof(), dispatched = this.activation;
    return () => owner === this.authority && dispatched === this.activation && proof === this.credentials.resumeProof();
  }

  async read(transport: DashboardTransport, signal?: AbortSignal): Promise<PublicProfileState> {
    const dispatched = this.authority, requested = this.activation;
    const path = "/api/v1/profile/state";
    const current = () => dispatched === this.authority && requested === this.activation && !requested.pending;
    const readState = () => transport.requestJsonResponse(path, signal === undefined ? undefined : { signal });
    return this.credentials.withProofLock(async () => {
      const draft = this.credentials.stateDraft();
      let response = await readState();
      let state = parseProfileState(response.body);
      if (draft !== null && response.ok && state.state === "signed-out" && state.signUpRequired === false
        && !state.logoutIncomplete && !state.resumable && current() && this.credentials.stateDraft() === draft) {
        this.credentials.saveDraft(null);
        response = await readState();
        state = parseProfileState(response.body);
      }
      if (current()) {
        const session = response.headers.get("x-relay-session"), proof = response.headers.get("x-relay-resume");
        if (state.state === "active" && (session !== null || proof !== null)) {
          if (!session || !proof) throw schemaError(path, "missing profile credential");
          this.credentials.activate(session, proof);
        }
        this.observe(state);
      }
      return state;
    }, signal);
  }

  async activate(transport: DashboardTransport, path: string, init: RequestInit, serialize = false): Promise<PublicProfileState> {
    const request: Activation = { pending: true };
    this.activation = request;
    const dispatch = async (): Promise<PublicProfileState> => {
      if (this.activation !== request) return staleSession();
      const predecessor = this.credentials.resumeProof();
      const response = await transport.requestJsonResponse(path, init);
      const state = parseProfileState(response.body);
      const settle = (): PublicProfileState => this.accept({ path, request, predecessor, state, headers: response.headers });
      return serialize ? settle() : this.credentials.withProofLock(settle);
    };
    try { return await (serialize ? this.credentials.withProofLock(dispatch) : dispatch()); }
    finally { request.pending = false; }
  }

  end(transport: DashboardTransport, path: string, body: unknown): Promise<PublicProfileState> {
    this.credentials.beginEnding();
    this.authority = undefined;
    return this.activate(transport, path, posted(body));
  }

  private observe(state: PublicProfileState): void {
    if (state.state !== "active") this.authority = undefined;
    else if (state.profileId !== this.authority?.profileId || state.epoch !== this.authority.epoch) this.authority = { profileId: state.profileId, epoch: state.epoch };
  }

  private accept({ path, request, predecessor, state, headers }: ActivationReply): PublicProfileState {
    const proof = headers.get("x-relay-resume"), next = headers.get("x-relay-session");
    const currentProof = this.credentials.resumeProof();
    const joined = state.state === "active" && currentProof !== null && currentProof === proof;
    if (this.activation !== request || predecessor !== currentProof && !joined) return staleSession();
    if (state.state === "active") {
      if (next === null || proof === null) throw schemaError(path, "missing profile credential");
      this.credentials.activate(next, proof);
      if (path === "/api/v1/profile/onboarding/complete") this.credentials.saveDraft(null);
      this.authority = { profileId: state.profileId, epoch: state.epoch };
    } else if (state.state === PROFILE_ONBOARDING_STATE) {
      if (next === null) throw schemaError(path, "missing onboarding credential");
      this.credentials.saveDraft(next);
    } else if (state.state === "signed-out") {
      this.credentials.clear();
      this.authority = undefined;
    }
    return state;
  }
}
