import { Hono, type Context } from "hono";
import { CancelProfileOnboardingDuoRequestSchema, CancelProfileOnboardingRequestSchema, CompleteProfileOnboardingRequestSchema, ConfirmProfileOnboardingDuoRequestSchema, ReopenProfileOnboardingBrowserRequestSchema, ProfileFirstRunCheckSchema, PublicProfileStateSchema, StartProfileOnboardingDuoRequestSchema } from "../../../../models/profiles/public-profile.js";
import { ProfileSessionRefusedError } from "../../../profiles/profile-errors.js";
import type { createSoloRequestIdentityCheckpoint } from "../../../transports/http/request-identity.js";
import { type DashboardComposeInput } from "./runtime-contracts.js";
import type { ProfileContext } from "./profile-context.js";
import type { activeMount } from "./profile-activation.js";
type App = Hono<{ Variables: { requestActorId: ReturnType<ReturnType<typeof createSoloRequestIdentityCheckpoint>["identify"]> } }>;
type Draft = NonNullable<ProfileContext["sessions"]["completedDraft"]>;

function replayDraft(ctx: ProfileContext, c: Context, completed: Draft) {
  const { sessions, machine, profileRuntime, activeState, issue } = ctx;
  const registry = machine.readProfileRegistry();
  if (sessions.transitioning || registry.activeProfileId !== completed.profileId || registry.sessionGeneration !== completed.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  if (completed.response.body.state === "active") {
    if (sessions.selection === undefined || sessions.selection.sessionId !== completed.activeSessionId || sessions.selection.profileId !== completed.profileId || sessions.selection.epoch !== completed.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    profileRuntime.storage.assertCurrent(sessions.selection.token);
    const { account } = activeState(completed.profileId, completed.epoch, registry);
    issue(c, sessions.selection);
    return c.json({ ...completed.response.body, account }, completed.response.status);
  }
  return c.json(completed.response.body, completed.response.status);
}

function completeDraft(ctx: ProfileContext, mountActive: ReturnType<typeof activeMount>) {
  const { sessions, input, publicFailure, profileRuntime, issue, currentOnboarding, carries } = ctx;
  return async (c: Context) => {
    const request = CompleteProfileOnboardingRequestSchema.parse(await c.req.json());
    const completed = sessions.completedDraft;
    if (completed?.operationId === request.operationId && carries(c.req.raw, completed.sessionId, "draft")) {
      return replayDraft(ctx, c, completed);
    }
    const draft = currentOnboarding(c.req.raw, request.operationId);
    sessions.transitioning = true;
    try {
      const active = await profileRuntime.storage.session.completeOnboarding(draft.token, request.operationId);
      sessions.onboardingSelection = undefined;
      let initialReport: Parameters<NonNullable<DashboardComposeInput["onInitialPreflight"]>>[0] | undefined;
      const firstRunCheck = () => ProfileFirstRunCheckSchema.parse({ scope: "local-startup", profileId: active.profileId, epoch: active.epoch,
        ...(initialReport === undefined ? { state: "unavailable", code: "PROFILE_FIRST_RUN_CHECK_UNAVAILABLE" }
          : { state: initialReport.results.some(result => result.status === "fail") ? "failed" : "passed", report: initialReport }) });
      const response = await mountActive(active, report => { initialReport = report; input.onInitialPreflight?.(report); }).then(result =>
        ({ status: 200 as const, body: PublicProfileStateSchema.parse({ ...result, firstRunCheck: firstRunCheck() }) }), (error: unknown) => {
        if (!(error instanceof Error)) throw error;
        const failure = publicFailure(error);
        return { status: failure.status, body: PublicProfileStateSchema.parse({ ...failure.body, firstRunCheck: firstRunCheck() }) };
      });
      let activeSessionId: string | undefined;
      if (response.body.state === "active") {
        if (sessions.selection === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
        activeSessionId = sessions.selection.sessionId;
        issue(c, sessions.selection);
      }
      sessions.completedDraft = { operationId: request.operationId, sessionId: draft.sessionId, profileId: active.profileId, epoch: active.epoch,
        response, ...(activeSessionId === undefined ? {} : { activeSessionId }) };
      return c.json(response.body, response.status);
    } finally { sessions.transitioning = false; }
  };
}

export function registerOnboarding(app: App, ctx: ProfileContext, mountActive: ReturnType<typeof activeMount>) {
  const { sessions, currentOnboarding, profileRuntime } = ctx;
  app.post("/api/v1/profile/onboarding/duo/browser", async c => {
    const request = CompleteProfileOnboardingRequestSchema.parse(await c.req.json()), draft = currentOnboarding(c.req.raw, request.operationId);
    return c.json(await profileRuntime.storage.session.showOnboardingBrowser(draft.token, request.operationId));
  });
  app.post("/api/v1/profile/onboarding/duo/reopen", async c => {
    const request = ReopenProfileOnboardingBrowserRequestSchema.parse(await c.req.json()), draft = currentOnboarding(c.req.raw, request.operationId);
    return c.json(await profileRuntime.storage.session.reopenOnboardingBrowser(draft.token, request.operationId, request.generation));
  });
  app.post("/api/v1/profile/onboarding/duo/portal", async c => {
    const request = CompleteProfileOnboardingRequestSchema.parse(await c.req.json()), draft = currentOnboarding(c.req.raw, request.operationId);
    return c.json(await profileRuntime.storage.session.openOnboardingPortal(draft.token, request.operationId));
  });
  app.post("/api/v1/profile/onboarding/duo/start", async c => {
    const request = StartProfileOnboardingDuoRequestSchema.parse(await c.req.json()), draft = currentOnboarding(c.req.raw, request.operationId);
    return c.json(await profileRuntime.storage.session.startOnboardingDuo(draft.token, request.operationId, request.method));
  });
  app.post("/api/v1/profile/onboarding/duo/confirm", async c => {
    const request = ConfirmProfileOnboardingDuoRequestSchema.parse(await c.req.json()), draft = currentOnboarding(c.req.raw, request.operationId);
    return c.json(profileRuntime.storage.session.confirmOnboardingDuo({ token: draft.token, operationId: request.operationId, method: request.method, attemptId: request.attemptId }));
  });
  app.post("/api/v1/profile/onboarding/duo/cancel", async c => {
    const request = CancelProfileOnboardingDuoRequestSchema.parse(await c.req.json()), draft = currentOnboarding(c.req.raw, request.operationId);
    return c.json(await profileRuntime.storage.session.cancelOnboardingDuo({ token: draft.token, operationId: request.operationId, method: request.method, attemptId: request.attemptId }));
  });
  app.post("/api/v1/profile/onboarding/cancel", async c => {
    const request = CancelProfileOnboardingRequestSchema.parse(await c.req.json()), draft = currentOnboarding(c.req.raw, request.operationId, true);
    sessions.transitioning = true;
    try {
      const result = await profileRuntime.storage.session.cancelOnboarding(draft.token, request.operationId);
      sessions.onboardingSelection = undefined;
      sessions.opening = undefined;
      return c.json(PublicProfileStateSchema.parse(result));
    } finally { sessions.transitioning = false; }
  });
  app.post("/api/v1/profile/onboarding/complete", completeDraft(ctx, mountActive));
}
