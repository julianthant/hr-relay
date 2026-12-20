import { Hono, type Context } from "hono";
import { join } from "node:path";
import { DashboardEnvironmentSchema } from "../../../../models/dashboard/environment.js";
import { multiplePeopleRefusal, PublicProfileStateSchema, type PublicProfileState } from "../../../../models/profiles/public-profile.js";
import { appendEmergencyFault } from "../../../logs/emergency-faults.js";
import { ProfileSessionRefusedError } from "../../../profiles/profile-errors.js";
import { startDashboardHttpServer, type DashboardHttpListener } from "../../../transports/http/http-server.js";
import type { createSoloRequestIdentityCheckpoint } from "../../../transports/http/request-identity.js";
import { registerDebugResponses } from "../../../transports/http/routes/debug-responses.js";
import { operatorMutationIngressGuard } from "../../../transports/http/routes/operator-mutation-ingress.js";
import { openStaticBundle, staticBundleHandler } from "../../../transports/http/static-bundle.js";
import { DASHBOARD_LAUNCH_NONCE_ENV } from "../../../transports/http/frontend-owner.js";
import { probeOwnedViteServer } from "../../host/local-vite-probe.js";
import { runtimeProfile } from "../../config/runtime-isolation.js";
import { RuntimeCustodyUncertainError } from "../../../storage/maintenance/startup-person-stores.js";
import { registerProfileAccountRoutes } from "./profile-account-routes.js";
import { docsDemoRefuses, type DashboardComposeInput } from "./runtime-contracts.js";
import { composeApplicationStop } from "./shutdown-custody.js";
import { applicationEnvironment, openProfileRuntime, profileContext, type ProfileContext, type Selection } from "./profile-context.js";
import { activeMount, profileAdmission, startupOpening } from "./profile-activation.js";
import { registerSignIn, logoutHandler, transitionGuard } from "./profile-sign-in-routes.js";
import { registerOnboarding } from "./profile-onboarding-routes.js";

const FRONTEND_PROBE_MS = 2000;

function profileIngress(ctx: ProfileContext) {
  const { loopback, demo, frontend, frontendPort, input, clock, env, machine, appVersion } = ctx;
  let frontendOwned = false;
  return async (c: Context, next: () => Promise<void>) => {
    if (!loopback(c.req.raw)) return c.json(PublicProfileStateSchema.parse({ state: "refused", code: "PROFILE_SESSION_STALE" }), 403);
    if (demo && docsDemoRefuses(c.req.raw, true)) return c.json({ state: "refused", code: "PROFILE_TRANSITION_BLOCKED" }, 403);
    if (frontend === "vite-dev" && !frontendOwned && new URL(`http://${c.req.header("host") ?? ""}`).port === String(frontendPort)) {
      const probe = await (input.frontendProbe ?? probeOwnedViteServer)({ port: frontendPort, signal: c.req.raw.signal,
        deadlineMonotonicMs: clock.monotonicMs() + FRONTEND_PROBE_MS, clock, ownerNonce: env[DASHBOARD_LAUNCH_NONCE_ENV] });
      if (probe.state === "not-owned" && probe.cleanupFailure !== undefined) {
        try {
          appendEmergencyFault({ stateRoot: machine.stateRoot, build: appVersion, code: "DASHBOARD_FRONTEND_NOT_OWNED", area: "profile-request",
            reason: "frontend-probe-cleanup-failed", now: clock.now() });
        } catch (logFailure) {
          process.stderr.write(`${JSON.stringify({ code: "DASHBOARD_FRONTEND_NOT_OWNED", reason: "frontend-probe-cleanup-failed",
            diagnostic: "boot-log-write-failed", cause: logFailure instanceof Error ? logFailure.name : typeof logFailure })}\n`);
        }
      }
      if (probe.state !== "owned") return c.json(PublicProfileStateSchema.parse({ state: "refused", code: "DASHBOARD_FRONTEND_NOT_OWNED" }), 403);
      frontendOwned = true;
    }
    return next();
  };
}

function signedOut(ctx: ProfileContext, request: Request) {
  const { machine, profileRuntime, uncredentialed, verifiedResumeBinding } = ctx;
  const registry = machine.readProfileRegistry(), signUpRequired = registry.profiles.length === 0;
  const resumable = verifiedResumeBinding(request, registry) !== undefined;
  const logoutIncomplete = registry.profiles.some(row => row.lifecycle === "cancelling")
    || profileRuntime.storage.session.logoutOperations().some(operation => operation.phase !== "complete");
  return { opens: !signUpRequired && uncredentialed(request) && !resumable && !logoutIncomplete,
    state: PublicProfileStateSchema.parse({ state: "signed-out", signUpRequired, ...(resumable && { resumable }), ...(logoutIncomplete && { logoutIncomplete }) }) };
}

async function unmountedReply(ctx: ProfileContext, c: Context, openAtStart: ReturnType<typeof startupOpening>): Promise<Response | "opened"> {
  const { machine, sessions, profileRuntime, carries } = ctx, { onboardingSelection: draft, pending } = sessions, request = c.req.raw;
  if (draft !== undefined && carries(request, draft.sessionId, "draft")) {
    return c.json(profileRuntime.storage.session.readOnboarding(draft.token, draft.operationId));
  }
  if (pending !== undefined && carries(request, pending.sessionId)) {
    const busyCounts = profileRuntime.logout.busyCounts(pending.profileId);
    return c.json(PublicProfileStateSchema.parse({ state: "cancelling", operationId: pending.operationId, busyCounts }));
  }
  const severalPeople = multiplePeopleRefusal(machine.readProfileRegistry().profiles);
  if (severalPeople !== undefined) return c.json(PublicProfileStateSchema.parse(severalPeople));
  const { opens, state } = signedOut(ctx, request);
  const opened = opens ? await openAtStart() : "signed-out";
  if (opened === "opened") return opened;
  return opened === "signed-out" ? c.json(state) : c.json(opened.body, opened.status);
}

function mountedState(ctx: ProfileContext, request: Request, mounted: Selection): PublicProfileState {
  const { machine, profileRuntime, carries, uncredentialed, current, activeState, verifiedResumeBinding } = ctx;
  if (!carries(request, mounted.sessionId)) {
    const resumable = verifiedResumeBinding(request) !== undefined;
    if (resumable || !uncredentialed(request)) {
      profileRuntime.storage.assertCurrent(mounted.token);
      return PublicProfileStateSchema.parse({ state: "signed-out", signUpRequired: false, ...(resumable && { resumable }) });
    }
    const severalPeople = multiplePeopleRefusal(machine.readProfileRegistry().profiles);
    if (severalPeople !== undefined) return PublicProfileStateSchema.parse(severalPeople);
  }
  const active = current(request);
  return PublicProfileStateSchema.parse(activeState(active.profileId, active.epoch));
}

function stateReader(ctx: ProfileContext, waitThrough: ReturnType<typeof transitionGuard>, openAtStart: ReturnType<typeof startupOpening>) {
  const { machine, sessions, uncredentialed, issue } = ctx;
  const readState = async (c: Context): Promise<Response> => {
    const request = c.req.raw, mounted = sessions.selection;
    c.header("cache-control", "no-store");
    waitThrough(request, "read");
    if (mounted === undefined) {
      const reply = await unmountedReply(ctx, c, openAtStart);
      return reply === "opened" ? readState(c) : reply;
    }
    const state = await machine.machine.withDashboardRegistryProof(() =>
      sessions.transitioning || sessions.selection !== mounted ? undefined : mountedState(ctx, request, mounted));
    waitThrough(request, "read");
    if (state === undefined || sessions.transitioning || sessions.selection !== mounted) {
      if (sessions.selection !== undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
      return readState(c);
    }
    if (state.state === "active" && uncredentialed(request)) issue(c, mounted);
    return c.json(state);
  };
  return readState;
}

export async function composeDashboardApplication(input: DashboardComposeInput): Promise<Readonly<{ port: number; shutdownRequested: Promise<void>; stop(): Promise<void> }>> {
  const environment = applicationEnvironment(input);
  const { machine, installation, clock, shutdownRequested, frontend, repoRoot } = environment;
  const bundle = frontend === "built-bundle" ? await openStaticBundle(join(repoRoot, "dist", "dashboard"), repoRoot) : undefined;
  const profileRuntime = await openProfileRuntime(environment);
  const app = new Hono<{ Variables: { requestActorId: ReturnType<ReturnType<typeof createSoloRequestIdentityCheckpoint>["identify"]> } }>();
  const ctx = profileContext(environment, profileRuntime, (): DashboardHttpListener => listener);
  const { debugEvents, publicFailure, current, activeState, retainedCustodyFailures, sessions } = ctx;
  registerDebugResponses(app, debugEvents);
  app.onError((error, c) => { const failure = publicFailure(error); return c.json(failure.body, failure.status); });
  app.use("/api/v1/profile/*", profileIngress(ctx));
  const waitThrough = transitionGuard(ctx);
  const mountActive = activeMount(ctx);
  const readState = stateReader(ctx, waitThrough, startupOpening(ctx, mountActive));
  app.get("/api/v1/profile/state", c => readState(c));
  app.get("/api/v1/environment", c => { c.header("Cache-Control", "no-store"); return c.json(DashboardEnvironmentSchema.parse({ kind: "installed", profile: runtimeProfile })); });
  app.use("/api/v1/profile/sign-in", operatorMutationIngressGuard);
  app.use("/api/v1/profile/resume", operatorMutationIngressGuard);
  app.use("/api/v1/profile/sign-up", operatorMutationIngressGuard);
  app.use("/api/v1/profile/logout", operatorMutationIngressGuard);
  app.use("/api/v1/profile/delete-account", operatorMutationIngressGuard);
  app.use("/api/v1/profile/onboarding/*", operatorMutationIngressGuard);
  app.use("/api/v1/profile/account/*", operatorMutationIngressGuard);
  app.use("/api/v1/profile/duo/reenrol/*", operatorMutationIngressGuard);
  const endSession = logoutHandler(ctx, waitThrough);
  registerSignIn(app, ctx, waitThrough, { admitProfile: profileAdmission(ctx, mountActive), endSession });
  registerOnboarding(app, ctx, mountActive);
  registerProfileAccountRoutes(app, {
    session: profileRuntime.storage.session, current, clock, publicFailure, waitThrough, activeState,
  });
  app.post("/api/v1/profile/logout", c => endSession(c, false));
  app.post("/api/v1/profile/delete-account", c => endSession(c, true));
  if (bundle !== undefined) app.use("*", staticBundleHandler(bundle));
  app.notFound(c => c.json(PublicProfileStateSchema.parse({ state: "refused", code: "PROFILE_SESSION_STALE" }), 401));
  const listener = await (async () => {
    try { return await startDashboardHttpServer({ app, port: input.backendPortOverride ?? input.isolation.backendPort }); }
    catch (error) {
      try { await profileRuntime?.logout.close(); } catch (cleanup) { throw new RuntimeCustodyUncertainError([error, cleanup]); }
      throw error;
    }
  })();
  sessions.registeredPort = listener.port;
  return Object.freeze({ port: listener.port, shutdownRequested, stop: composeApplicationStop({
    input, profileRuntime, listener, machine, installation, clock, retainedCustodyFailures,
    beginTransition: () => { sessions.transitioning = true; },
    readSelectedRuntime: () => sessions.selection?.runtime ?? sessions.pending?.runtime,
  }) });
}
