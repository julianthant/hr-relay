import type { Context } from "hono";
import { z } from "zod";
import {
  CancelProfileOnboardingDuoRequestSchema,
  CompleteProfileOnboardingRequestSchema,
  ConfirmProfileOnboardingDuoRequestSchema,
  DuoReenrolStateSchema,
  ProfileDetailsChangeRequestSchema,
  ProfileDetailsChangeResultSchema,
  ProfileDuoKeyChangeRequestSchema,
  ProfileDuoKeyChangeResponseSchema,
  ProfileDuoKeysReadSchema,
  ProfileLoginChangeResultSchema,
  ProfilePasswordChangeRequestSchema,
  ProfileUsernameChangeRequestSchema,
  PublicProfileStateSchema,
  ReopenProfileOnboardingBrowserRequestSchema,
  StartProfileOnboardingDuoRequestSchema,
  type PublicProfileState,
} from "../../../../models/profiles/public-profile.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { ProfileSessionRefusedError } from "../../../profiles/profile-errors.js";
import type { ProfileRuntimeStorage } from "../../../profiles/profile-runtime.js";
import type { DashboardApp } from "../../../transports/http/routes/api-types.js";

type Session = Pick<ProfileRuntimeStorage["session"],
  "changePassword" | "changeUsername" | "changeDetails" | "readDuoKeys" | "changeDuoKey"
  | "beginDuoReenrol" | "readDuoReenrol" | "showDuoReenrolBrowser" | "reopenDuoReenrolBrowser" | "openDuoReenrolPortal"
  | "startDuoReenrol" | "confirmDuoReenrol" | "cancelDuoReenrolAttempt" | "cancelDuoReenrol" | "commitDuoReenrol">;

interface ProfileAccountRouteDeps {
  readonly session: Session;
  readonly current: (request: Request) => Readonly<{ token: string; profileId: string; epoch: number }>;
  readonly clock: Pick<Clock, "now">;
  readonly publicFailure: (error: Error) => void;
  readonly waitThrough: (request: Request, ask: "duo") => void;
  readonly activeState: (profileId: string, epoch: number) => Extract<PublicProfileState, { state: "active" }>;
}

function changeLogin(c: Context, change: (token: string, at: string) => ReturnType<Session["changePassword"]>,
  { current, clock, publicFailure }: ProfileAccountRouteDeps) {
  const result = change(current(c.req.raw).token, clock.now().toISOString());
  if (result.state === "refused") return c.json(ProfileLoginChangeResultSchema.parse({ state: "refused", code: result.code }));
  let diagnostics: { diagnostics: "unrecorded" } | undefined;
  if (result.failure instanceof Error) {
    try { publicFailure(result.failure); }
    catch { diagnostics = { diagnostics: "unrecorded" }; }
  }
  if (result.state === "unknown") return c.json(ProfileLoginChangeResultSchema.parse({ state: "unknown", code: "PROFILE_LOGIN_CHANGE_UNKNOWN", ...diagnostics }));
  return c.json(ProfileLoginChangeResultSchema.parse({ state: "changed", ...(result.durability === undefined ? {} : { durability: result.durability }), ...diagnostics }));
}

type DuoReenrolResponse = (token: string, body: unknown, deps: ProfileAccountRouteDeps) => unknown;

async function serveDuoReenrol(c: Context, respond: DuoReenrolResponse, deps: ProfileAccountRouteDeps) {
  const { waitThrough, current } = deps;
  waitThrough(c.req.raw, "duo");
  current(c.req.raw);
  const body: unknown = await c.req.json();
  waitThrough(c.req.raw, "duo");
  return c.json(await respond(current(c.req.raw).token, body, deps));
}

const duoReenrolResponses = {
  begin: (token, body, { session }) => {
    z.strictObject({}).parse(body);
    return DuoReenrolStateSchema.parse(session.beginDuoReenrol(token));
  },
  read: (token, body, { session }) => {
    const request = CompleteProfileOnboardingRequestSchema.parse(body);
    return DuoReenrolStateSchema.parse(session.readDuoReenrol(token, request.operationId));
  },
  browser: async (token, body, { session }) => {
    const request = CompleteProfileOnboardingRequestSchema.parse(body);
    return DuoReenrolStateSchema.parse(await session.showDuoReenrolBrowser(token, request.operationId));
  },
  reopen: async (token, body, { session }) => {
    const request = ReopenProfileOnboardingBrowserRequestSchema.parse(body);
    return DuoReenrolStateSchema.parse(await session.reopenDuoReenrolBrowser(token, request.operationId, request.generation));
  },
  portal: async (token, body, { session }) => {
    const request = CompleteProfileOnboardingRequestSchema.parse(body);
    return DuoReenrolStateSchema.parse(await session.openDuoReenrolPortal(token, request.operationId));
  },
  start: async (token, body, { session }) => {
    const request = StartProfileOnboardingDuoRequestSchema.parse(body);
    return DuoReenrolStateSchema.parse(await session.startDuoReenrol(token, request.operationId, request.method));
  },
  confirm: (token, body, { session }) => {
    const request = ConfirmProfileOnboardingDuoRequestSchema.parse(body);
    return DuoReenrolStateSchema.parse(session.confirmDuoReenrol({ token, operationId: request.operationId, method: request.method, attemptId: request.attemptId }));
  },
  cancelAttempt: async (token, body, { session }) => {
    const request = CancelProfileOnboardingDuoRequestSchema.parse(body);
    return DuoReenrolStateSchema.parse(await session.cancelDuoReenrolAttempt({ token, operationId: request.operationId, method: request.method, attemptId: request.attemptId }));
  },
  cancel: async (token, body, { session, activeState }) => {
    const request = CompleteProfileOnboardingRequestSchema.parse(body);
    const result = await session.cancelDuoReenrol(token, request.operationId);
    return PublicProfileStateSchema.parse(activeState(result.profileId, result.epoch));
  },
  commitDuoReenrol: async (token, body, { session, activeState }) => {
    const request = CompleteProfileOnboardingRequestSchema.parse(body);
    const result = await session.commitDuoReenrol(token, request.operationId);
    return PublicProfileStateSchema.parse(activeState(result.profileId, result.epoch));
  },
} satisfies Record<string, DuoReenrolResponse>;

export function registerProfileAccountRoutes(app: DashboardApp, deps: ProfileAccountRouteDeps): void {
  const { current, session } = deps;
  app.post("/api/v1/profile/account/password", async c => {
    const request = ProfilePasswordChangeRequestSchema.parse(await c.req.json());
    return changeLogin(c, (token, at) => session.changePassword(token, { ...request, at }), deps);
  });
  app.post("/api/v1/profile/account/username", async c => {
    const request = ProfileUsernameChangeRequestSchema.parse(await c.req.json());
    return changeLogin(c, (token, at) => session.changeUsername(token, { ...request, at }), deps);
  });
  app.post("/api/v1/profile/account/details", async c => {
    const request = ProfileDetailsChangeRequestSchema.parse(await c.req.json());
    const result = session.changeDetails(current(c.req.raw).token, request);
    return c.json(ProfileDetailsChangeResultSchema.parse(result.state === "changed" ? result : { state: "refused", code: result.code }));
  });
  app.get("/api/v1/profile/account/duo-keys", c => {
    const { token, profileId, epoch } = current(c.req.raw);
    c.header("cache-control", "no-store");
    return c.json(ProfileDuoKeysReadSchema.parse({ profileId, epoch, snapshot: session.readDuoKeys(token) }));
  });
  app.post("/api/v1/profile/account/duo-keys", async c => {
    const { token, profileId, epoch } = current(c.req.raw);
    const request = ProfileDuoKeyChangeRequestSchema.parse(await c.req.json());
    if (request.profileId !== profileId || request.epoch !== epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    c.header("cache-control", "no-store");
    return c.json(ProfileDuoKeyChangeResponseSchema.parse({ profileId, epoch, commandId: request.change.commandId,
      result: session.changeDuoKey(token, request.change) }));
  });
  app.post("/api/v1/profile/duo/reenrol/begin", c => serveDuoReenrol(c, duoReenrolResponses.begin, deps));
  app.post("/api/v1/profile/duo/reenrol/read", c => serveDuoReenrol(c, duoReenrolResponses.read, deps));
  app.post("/api/v1/profile/duo/reenrol/browser", c => serveDuoReenrol(c, duoReenrolResponses.browser, deps));
  app.post("/api/v1/profile/duo/reenrol/reopen", c => serveDuoReenrol(c, duoReenrolResponses.reopen, deps));
  app.post("/api/v1/profile/duo/reenrol/portal", c => serveDuoReenrol(c, duoReenrolResponses.portal, deps));
  app.post("/api/v1/profile/duo/reenrol/start", c => serveDuoReenrol(c, duoReenrolResponses.start, deps));
  app.post("/api/v1/profile/duo/reenrol/confirm", c => serveDuoReenrol(c, duoReenrolResponses.confirm, deps));
  app.post("/api/v1/profile/duo/reenrol/cancel-attempt", c => serveDuoReenrol(c, duoReenrolResponses.cancelAttempt, deps));
  app.post("/api/v1/profile/duo/reenrol/cancel", c => serveDuoReenrol(c, duoReenrolResponses.cancel, deps));
  app.post("/api/v1/profile/duo/reenrol/commit", c => serveDuoReenrol(c, duoReenrolResponses.commitDuoReenrol, deps));
}
