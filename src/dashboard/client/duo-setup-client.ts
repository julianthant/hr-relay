import { CancelProfileOnboardingDuoRequestSchema, CancelProfileOnboardingRequestSchema, CompleteProfileOnboardingRequestSchema, ConfirmProfileOnboardingDuoRequestSchema,
  DuoReenrolStateSchema, ReopenProfileOnboardingBrowserRequestSchema, StartProfileOnboardingDuoRequestSchema, type CancelProfileOnboardingDuoRequest,
  type CancelProfileOnboardingRequest, type CompleteProfileOnboardingRequest, type ConfirmProfileOnboardingDuoRequest, type DuoReenrolState, type PublicProfileState,
  type ReopenProfileOnboardingBrowserRequest, type StartProfileOnboardingDuoRequest } from "../../models/profiles/public-profile.js";
import { schemaError } from "./errors.js";
import type { ProfileSession } from "./profile-session.js";
import { codedReenrolFailure, parseProfileState, posted } from "./profile-wire.js";
import { parseOrThrow } from "./queries/query-parse.js";
import type { DashboardTransport, JsonResponse } from "./transport.js";

interface OnboardingClient {
  completeProfileOnboarding(request: CompleteProfileOnboardingRequest): Promise<PublicProfileState>;
  cancelProfileOnboardingDuo(request: CancelProfileOnboardingDuoRequest): Promise<PublicProfileState>;
  cancelProfileOnboarding(request: CancelProfileOnboardingRequest): Promise<PublicProfileState>;
  showProfileOnboardingBrowser(request: CompleteProfileOnboardingRequest): Promise<PublicProfileState>;
  reopenProfileOnboardingBrowser(request: ReopenProfileOnboardingBrowserRequest): Promise<PublicProfileState>;
  openProfileOnboardingPortal(request: CompleteProfileOnboardingRequest): Promise<PublicProfileState>;
  startProfileOnboardingDuo(request: StartProfileOnboardingDuoRequest): Promise<PublicProfileState>;
  confirmProfileOnboardingDuo(request: ConfirmProfileOnboardingDuoRequest): Promise<PublicProfileState>;
}

interface DuoReenrolClient {
  beginProfileDuoReenrol(): Promise<DuoReenrolState>;
  readProfileDuoReenrol(request: CompleteProfileOnboardingRequest): Promise<DuoReenrolState>;
  showProfileDuoReenrolBrowser(request: CompleteProfileOnboardingRequest): Promise<DuoReenrolState>;
  reopenProfileDuoReenrolBrowser(request: ReopenProfileOnboardingBrowserRequest): Promise<DuoReenrolState>;
  openProfileDuoReenrolPortal(request: CompleteProfileOnboardingRequest): Promise<DuoReenrolState>;
  startProfileDuoReenrol(request: StartProfileOnboardingDuoRequest): Promise<DuoReenrolState>;
  confirmProfileDuoReenrol(request: ConfirmProfileOnboardingDuoRequest): Promise<DuoReenrolState>;
  cancelProfileDuoReenrolAttempt(request: CancelProfileOnboardingDuoRequest): Promise<DuoReenrolState>;
  cancelProfileDuoReenrol(request: CompleteProfileOnboardingRequest): Promise<PublicProfileState>;
  commitProfileDuoReenrol(request: CompleteProfileOnboardingRequest): Promise<PublicProfileState>;
}

export interface DuoSetupClient extends OnboardingClient, DuoReenrolClient {}

const REENROL_CONTEXT = "POST /api/v1/profile/duo/reenrol";

function createOnboardingClient(transport: DashboardTransport, session: ProfileSession): OnboardingClient {
  const change = async (path: string, body: unknown): Promise<PublicProfileState> => parseProfileState((await transport.requestJsonResponse(path, posted(body))).body);
  return {
    async completeProfileOnboarding(request) {
      return session.activate(transport, "/api/v1/profile/onboarding/complete", posted(CompleteProfileOnboardingRequestSchema.parse(request)));
    },
    async cancelProfileOnboardingDuo(request) {
      return change("/api/v1/profile/onboarding/duo/cancel", CancelProfileOnboardingDuoRequestSchema.parse(request));
    },
    async cancelProfileOnboarding(request) {
      return session.activate(transport, "/api/v1/profile/onboarding/cancel", posted(CancelProfileOnboardingRequestSchema.parse(request)));
    },
    async showProfileOnboardingBrowser(request) {
      return change("/api/v1/profile/onboarding/duo/browser", CompleteProfileOnboardingRequestSchema.parse(request));
    },
    async reopenProfileOnboardingBrowser(request) {
      return change("/api/v1/profile/onboarding/duo/reopen", ReopenProfileOnboardingBrowserRequestSchema.parse(request));
    },
    async openProfileOnboardingPortal(request) {
      return change("/api/v1/profile/onboarding/duo/portal", CompleteProfileOnboardingRequestSchema.parse(request));
    },
    async startProfileOnboardingDuo(request) {
      return change("/api/v1/profile/onboarding/duo/start", StartProfileOnboardingDuoRequestSchema.parse(request));
    },
    async confirmProfileOnboardingDuo(request) {
      return change("/api/v1/profile/onboarding/duo/confirm", ConfirmProfileOnboardingDuoRequestSchema.parse(request));
    },
  };
}

function acceptReenrol(session: ProfileSession, response: JsonResponse, operationId?: string): DuoReenrolState {
  const failure = codedReenrolFailure(response.status, response.body);
  if (failure !== undefined) throw failure;
  if (!response.ok) throw schemaError(REENROL_CONTEXT, "unexpected setup status");
  const state = parseOrThrow(DuoReenrolStateSchema, REENROL_CONTEXT, response.body), owner = session.current();
  if (operationId !== undefined && state.operationId !== operationId) throw schemaError(REENROL_CONTEXT, "re-enrolment operation identity mismatch");
  if (owner !== undefined && state.profileId !== owner.profileId) throw schemaError(REENROL_CONTEXT, "re-enrolment profile identity mismatch");
  return state;
}

function acceptCompletion(session: ProfileSession, response: JsonResponse): PublicProfileState {
  const state = parseProfileState(response.body), owner = session.current();
  if (!response.ok && state.state === "active") throw schemaError(REENROL_CONTEXT, "unexpected completion status");
  if (owner !== undefined && state.state === "active" && state.profileId !== owner.profileId) throw schemaError(REENROL_CONTEXT, "re-enrolment profile identity mismatch");
  return state;
}

function createDuoReenrolClient(transport: DashboardTransport, session: ProfileSession): DuoReenrolClient {
  const change = async (path: string, request: CompleteProfileOnboardingRequest): Promise<DuoReenrolState> =>
    acceptReenrol(session, await transport.requestJsonResponse(path, posted(request)), request.operationId);
  const finish = async (path: string, request: CompleteProfileOnboardingRequest): Promise<PublicProfileState> =>
    acceptCompletion(session, await transport.requestJsonResponse(path, posted(request)));
  return {
    async beginProfileDuoReenrol() {
      return acceptReenrol(session, await transport.requestJsonResponse("/api/v1/profile/duo/reenrol/begin", posted({})));
    },
    async readProfileDuoReenrol(request) {
      return change("/api/v1/profile/duo/reenrol/read", CompleteProfileOnboardingRequestSchema.parse(request));
    },
    async showProfileDuoReenrolBrowser(request) {
      return change("/api/v1/profile/duo/reenrol/browser", CompleteProfileOnboardingRequestSchema.parse(request));
    },
    async reopenProfileDuoReenrolBrowser(request) {
      return change("/api/v1/profile/duo/reenrol/reopen", ReopenProfileOnboardingBrowserRequestSchema.parse(request));
    },
    async openProfileDuoReenrolPortal(request) {
      return change("/api/v1/profile/duo/reenrol/portal", CompleteProfileOnboardingRequestSchema.parse(request));
    },
    async startProfileDuoReenrol(request) {
      return change("/api/v1/profile/duo/reenrol/start", StartProfileOnboardingDuoRequestSchema.parse(request));
    },
    async confirmProfileDuoReenrol(request) {
      return change("/api/v1/profile/duo/reenrol/confirm", ConfirmProfileOnboardingDuoRequestSchema.parse(request));
    },
    async cancelProfileDuoReenrolAttempt(request) {
      return change("/api/v1/profile/duo/reenrol/cancel-attempt", CancelProfileOnboardingDuoRequestSchema.parse(request));
    },
    async cancelProfileDuoReenrol(request) {
      return finish("/api/v1/profile/duo/reenrol/cancel", CompleteProfileOnboardingRequestSchema.parse(request));
    },
    async commitProfileDuoReenrol(request) {
      return finish("/api/v1/profile/duo/reenrol/commit", CompleteProfileOnboardingRequestSchema.parse(request));
    },
  };
}

export function createDuoSetupClient(transport: DashboardTransport, session: ProfileSession): DuoSetupClient {
  return { ...createOnboardingClient(transport, session), ...createDuoReenrolClient(transport, session) };
}
