import { type Context } from "hono";
import { createHmac } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { hostConfigFacts } from "../../../../models/config/host-display.js";
import { ConfigSchema } from "../../../../models/config/schema.js";
import { runtimeProfiles, DashboardFrontendModeSchema } from "../../../../models/config/define-runtime-isolation.js";
import { assertNoMigratedEnvironmentKeys, hostAwareResolutionEnvironment } from "../../../../models/config/secrets.js";
import { readyPeople } from "../../../../models/profiles/profile.js";
import { PublicProfileStateSchema, PROFILE_WAIT_CODES, type PublicProfileState } from "../../../../models/profiles/public-profile.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { appendEmergencyFault } from "../../../logs/emergency-faults.js";
import { serializeTokenedErrorCauses } from "../../../../models/failures/error-origins.js";
import { ProfileSessionRefusedError } from "../../../profiles/profile-errors.js";
import { copySigninFixtureBrowser, createProfileOnboardingDuoProvider } from "../../../runtime/browser/onboarding-duo-provider.js";
import { requireRuntimeAdmission } from "../../../storage/admission/admission-identity.js";
import { PROFILE_ONBOARDING_BROWSER_DIRECTORY } from "../../../storage/browser-root-contract.js";
import { createBrowserRoots } from "../../../storage/browser-roots.js";
import { createProfileVerifiers } from "../../../storage/configuration/verifier-store.js";
import { ensureChildDirectory } from "../../../storage/configuration/credential-safe-file.js";
import { failureStatus } from "../../../transports/http/routes/failure-status.js";
import { probePrimaryDisplay } from "../../host/primary-display.js";
import { runtimeBranch } from "../../config/launch-workspace.js";
import { applicationDataWorkspace, runtimeProfile } from "../../config/runtime-isolation.js";
import { composeProfileRuntime } from "../profile-runtime.js";
import { RuntimeCustodyUncertainError } from "../../../storage/maintenance/startup-person-stores.js";
import { PackageVersionSchema } from "./package-version.js";
import { docsDemoRegistryBinding, type DashboardComposeInput, type DashboardRuntime } from "./runtime-contracts.js";
import { retainPublicFailureCustody } from "./shutdown-custody.js";
import type { DashboardHttpListener } from "../../../transports/http/http-server.js";

export type Selection = { sessionId: string; token: string; profileId: string; epoch: number; runtime: DashboardRuntime };
export type ResumeBinding = { installationId: string; profileId: string; epoch: number; origin: string };

export type OpeningRefusal = Readonly<{ status: ReturnType<ReturnType<typeof profileFailures>["publicFailure"]>["status"] | 200; body: PublicProfileState }>;

class ProfileSessions {
  selection: Selection | undefined;
  onboardingSelection: { sessionId: string; token: string; operationId: string; profileId: string } | undefined;
  completedDraft: { operationId: string; sessionId: string; profileId: string; epoch: number;
    response: { status: ReturnType<ReturnType<typeof profileFailures>["publicFailure"]>["status"] | 200; body: PublicProfileState }; activeSessionId?: string } | undefined;
  pending: { sessionId: string; operationId: string; profileId: string; epoch: number; runtime: DashboardRuntime; deleting: boolean } | undefined;
  transitioning = false;
  opening: Promise<OpeningRefusal | undefined> | undefined;
  openedFrom: Omit<ResumeBinding, "origin"> | undefined;
  resumeInFlight: { predecessor: ResumeBinding; result: Promise<PublicProfileState> } | undefined;
  registeredPort: number;
  constructor(port: number) { this.registeredPort = port; }
}

export function applicationEnvironment(input: DashboardComposeInput) {
  let resolveApplicationQuit: () => void = () => undefined;
  const shutdownRequested = new Promise<void>(resolve => { resolveApplicationQuit = resolve; });
  input.lifetimeLock.assertHeld();
  if (requireRuntimeAdmission(input.admission).lifetime !== input.lifetimeLock) throw new Error("runtime-lifetime-admission-mismatch");
  const env = input.env ?? hostAwareResolutionEnvironment(probePrimaryDisplay);
  assertNoMigratedEnvironmentKeys(env);
  const machine = requireRuntimeAdmission(input.admission), clock = input.clock ?? systemClock, demo = docsDemoRegistryBinding(machine) !== undefined;
  const installation = machine.readInstallationContext();
  if (installation === undefined) throw new Error("profile-application-installation-required");
  validateCopy(input, machine, installation.workspace);
  const repoRoot = input.repoRoot ?? process.cwd();
  const frontend = DashboardFrontendModeSchema.default("vite-dev").parse(input.frontend);
  return { input, shutdownRequested, resolveApplicationQuit, env, machine, clock, demo, installation, repoRoot, frontend };
}

type Environment = ReturnType<typeof applicationEnvironment>;

function validateCopy(input: DashboardComposeInput, machine: Environment["machine"], installedWorkspace: string) {
  if (input.copySignin !== undefined) {
    const profile = input.copySignin.profile, ports = runtimeBranch?.binding ?? runtimeProfiles[profile];
    const workspace = applicationDataWorkspace(undefined, profile);
    const wrongPorts = () => input.isolation.backendPort !== ports.backendPort || input.isolation.frontendPort !== ports.frontendPort || input.lifetimeLock.port !== ports.lockPort;
    if (runtimeProfile === "production" || profile !== runtimeProfile || input.backendPortOverride !== undefined || input.frontendPortOverride !== undefined
      || wrongPorts() || installedWorkspace !== workspace
      || machine.stateRoot !== join(workspace, input.isolation.stateRoot) || realpathSync(machine.stateRoot) !== machine.stateRoot
      || machine.artifactRoot !== join(workspace, input.isolation.artifactRoot) || realpathSync(machine.artifactRoot) !== machine.artifactRoot
      || input.onboardingDuo !== undefined) throw new Error("copy-signin-target-refused");
  }
}

export async function openProfileRuntime({ env, input, repoRoot, machine, clock }: Environment) {
  const facts = hostConfigFacts(env);
  let onboardingDuo = input.onboardingDuo;
  if (onboardingDuo === undefined) {
    const browsers = join(machine.stateRoot, "browsers"), browserRoot = join(browsers, PROFILE_ONBOARDING_BROWSER_DIRECTORY);
    ensureChildDirectory(machine.stateRoot, browsers, "onboarding browsers", { creationMode: 0o700, requiredMode: 0o700 });
    ensureChildDirectory(browsers, browserRoot, "onboarding browsers", { creationMode: 0o700, requiredMode: 0o700 });
    onboardingDuo = createProfileOnboardingDuoProvider({ browserRoots: createBrowserRoots(machine), browserRoot, extensionDirectory: join(realpathSync(repoRoot), "fast-duo"),
      clock, copySignin: input.copySignin, ...(input.copySignin === undefined ? {} : copySigninFixtureBrowser()), closeProofMs: ConfigSchema.shape.browser.parse(undefined).closeProofMs });
  }
  const profile = composeProfileRuntime({ admission: machine, clock, hostFacts: facts,  onboardingDuo });
  try { await profile.storage.session.recoverOnboarding(); }
  catch (error) {
    try { await profile.logout.close(); }
    catch (cleanup) { throw new RuntimeCustodyUncertainError([error, cleanup]); }
    throw error;
  }
  return profile;
}

function profileFailures({ machine, clock, repoRoot }: Environment) {
  const appVersion = PackageVersionSchema.parse(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))).version;
  const debugEvents = { emit(input: unknown) {
    const failure = z.object({ code: z.string(), reason: z.string(), method: z.string().optional(), route: z.string().optional() }).parse(input);
    if (PROFILE_WAIT_CODES.has(failure.code)) return;
    appendEmergencyFault({ stateRoot: machine.stateRoot, build: appVersion, code: failure.code, area: "profile-request",
      reason: failure.reason, now: clock.now() });
  } };
  const retainedCustodyFailures: unknown[] = [];
  const publicFailure = (error: Error) => {
    const custodyUnproved = retainPublicFailureCustody(error, retainedCustodyFailures);
    const mapped = failureStatus(error);
    const causes = error instanceof ProfileSessionRefusedError && PROFILE_WAIT_CODES.has(error.code) ? [] : mapped.status === 500 || error.cause !== undefined || mapped.body.code === "CREDENTIAL_CONVERSION_REQUIRED" ? serializeTokenedErrorCauses(error) : [];
    for (const cause of causes) {
      appendEmergencyFault({ stateRoot: machine.stateRoot, build: appVersion, code: cause.code, cause,
        area: "profile-request", reason: cause.token ?? "profile-request-cause", now: clock.now() });
    }
    if (error instanceof ProfileSessionRefusedError) return { status: 409 as const,
      body: PublicProfileStateSchema.parse({ state: "refused", code: error.code, busyCounts: error.busyCounts }) };
    const busyCounts = error instanceof RuntimeCustodyUncertainError && error.cause instanceof ProfileSessionRefusedError ? error.cause.busyCounts : undefined;
    return { status: mapped.status, body: PublicProfileStateSchema.parse({ state: "error",
      code: custodyUnproved ? "RUNTIME_CUSTODY_UNCERTAIN" : mapped.body.code, busyCounts }) };
  };
  return { debugEvents, retainedCustodyFailures, publicFailure, appVersion };
}

function sameSite(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  return site === null || site === "same-origin" || site === "none";
}

function sessionProofs(machine: Environment["machine"], sessions: ProfileSessions) {
  const verifiers = createProfileVerifiers(machine.stateRoot);
  const sessionHeader = "x-relay-session", resumeHeader = "x-relay-resume";
  const originOf = (request: Request) => new URL(`http://${request.headers.get("host")}`).origin;
  const credential = (request: Request, secret: string, purpose: "active" | "draft" = "active") =>
    purpose + "." + createHmac("sha256", secret).update(JSON.stringify([purpose, originOf(request)])).digest("hex");
  const carries = (request: Request, secret: string, purpose: "active" | "draft" = "active") =>
    request.headers.get(sessionHeader) === credential(request, secret, purpose);
  const uncredentialed = (request: Request) => request.headers.get(sessionHeader) === null && sameSite(request);
  const bindingFor = (request: Request, registry = machine.readProfileRegistry()) => {
    return registry.activeProfileId === null ? undefined : { installationId: registry.installationId,
      profileId: registry.activeProfileId, epoch: registry.sessionGeneration, origin: originOf(request) };
  };
  const verifiedResumeBinding = (request: Request, registry = machine.readProfileRegistry()) => {
    const current = bindingFor(request, registry);
    if (current === undefined) return undefined;
    const proof = request.headers.get(resumeHeader);
    const bindings = [sessions.resumeInFlight?.predecessor ?? current, ...(sessions.openedFrom === undefined ? [] : [{ ...sessions.openedFrom, origin: current.origin }])];
    return bindings.find(bound => bound.origin === current.origin && bound.installationId === current.installationId && bound.profileId === current.profileId
      && (current.epoch === bound.epoch || current.epoch === bound.epoch + 1) && verifiers.verifyResumeProof(bound, proof));
  };
  const issue = (c: Context, active: Selection, verifiedPredecessor?: string) => {
    const binding = bindingFor(c.req.raw);
    if (sessions.selection !== active || binding?.profileId !== active.profileId || binding.epoch !== active.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    const proof = verifiers.issueResumeProof(binding, verifiedPredecessor);
    c.header("cache-control", "no-store");
    c.header(sessionHeader, credential(c.req.raw, active.sessionId));
    c.header(resumeHeader, proof);
  };
  return { carries, uncredentialed, verifiedResumeBinding, issue, credential, sessionHeader, resumeHeader };
}

function validLoopback(request: Request, host: string, allowedPorts: number[]) {
  const url = new URL(`http://${host}`);
  return (url.hostname === "127.0.0.1" || url.hostname === "localhost") && allowedPorts.includes(Number(url.port || 80))
    && url.pathname === "/" && url.search === "" && url.hash === "" && url.username === "" && url.password === ""
    && (request.headers.get("origin") === null || request.headers.get("origin") === url.origin);
}

export function profileContext(environment: Environment, profileRuntime: Awaited<ReturnType<typeof openProfileRuntime>>, listener: () => DashboardHttpListener) {
  const { input, frontend, machine } = environment;
  const failures = profileFailures(environment);
  const sessions = new ProfileSessions(input.backendPortOverride ?? input.isolation.backendPort);
  const proofs = sessionProofs(machine, sessions);
  const { carries, uncredentialed } = proofs;
  const frontendPort = input.frontendPortOverride || input.isolation.frontendPort;
  const loopback = (request: Request): boolean => {
    const host = request.headers.get("host");
    if (host === null || !URL.canParse(`http://${host}`)) return false;
    return validLoopback(request, host, frontend === "vite-dev" ? [sessions.registeredPort, frontendPort] : [sessions.registeredPort]);
  };
  const authenticatedSelection = (request: Request): Selection => {
    if (!loopback(request) || sessions.transitioning || sessions.selection === undefined
      || !carries(request, sessions.selection.sessionId) && !uncredentialed(request)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    return sessions.selection;
  };
  const assertAdmitted = (request: Request, selected: Selection): void => {
    profileRuntime.storage.assertCurrent(selected.token);
    if (carries(request, selected.sessionId)) return;
    const ready = readyPeople(machine.readProfileRegistry().profiles);
    if (ready.length !== 1 || ready.at(0)?.profileId !== selected.profileId) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  };
  const current = (request: Request): Selection => {
    const selected = authenticatedSelection(request);
    assertAdmitted(request, selected);
    return selected;
  };
  const currentOnboarding = (request: Request, operationId: string, abort = false) => {
    const draft = sessions.onboardingSelection;
    if (!loopback(request) || sessions.transitioning || draft === undefined || draft.operationId !== operationId
      || !carries(request, draft.sessionId, "draft")) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    if (abort) profileRuntime.storage.session.assertOnboardingAbort(draft.token, operationId);
    else profileRuntime.storage.session.readOnboarding(draft.token, operationId);
    return draft;
  };
  const activeState = (profileId: string, epoch: number, registry = machine.readProfileRegistry()) => {
    const row = registry.profiles.find(value => value.profileId === profileId);
    if (row === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    return { state: "active" as const, profileId, epoch, duoState: row.duoState,
      account: profileRuntime.storage.session.account(row) };
  };
  return { ...environment, ...failures, ...proofs, sessions, profileRuntime, listener, frontendPort, loopback,
    authenticatedSelection, assertAdmitted, current, currentOnboarding, activeState };
}

export type ProfileContext = ReturnType<typeof profileContext>;
