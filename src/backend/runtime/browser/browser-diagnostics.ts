import type { Page, ConsoleMessage, Request, Response } from "playwright";
import type { BrowserSystemId, WorkflowId } from "../../../rules/identity/ids.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { BrowserScreenshotEvidence } from "../../../workflow-kit/session.js";
import { isDuoOrigin } from "../../systems/browser-shared/authenticated-application.js";
import { BrowserLandingStallError, type SystemLoginContext, type SystemLoginRecipe } from "../../systems/browser-shared/login-contract.js";

type DuoResourceFailure = Readonly<{ resource: "script" | "fetch" | "xhr"; status: number | undefined }>;
type DuoLoadObservation = { available: boolean; failure?: DuoResourceFailure; pageError: boolean };
type DuoLoadScope = { enabled: boolean; attached: boolean; active: number; observation: DuoLoadObservation | undefined };
type LoginBinding = Readonly<{ login: SystemLoginRecipe }>;

function recordDuoFailure(observation: DuoLoadObservation | undefined, page: Page, request: Request, status?: number): void {
  if (observation?.available !== true || observation.failure !== undefined) return;
  const resource = request.resourceType();
  if (resource !== "script" && resource !== "fetch" && resource !== "xhr") return;
  if (request.serviceWorker() !== null || request.isNavigationRequest()) return;
  const frame = request.frame();
  if (frame === page.mainFrame() && isDuoOrigin(URL.parse(frame.url()))) observation.failure = { resource, status };
}

function describeDuoLoad(observation: DuoLoadObservation): string {
  if (!observation.available) return "Duo load: observer unavailable";
  const failure = observation.failure;
  let resource = "no observed resource failure";
  if (failure !== undefined) resource = `${failure.resource} ${failure.status === undefined ? "transport failure" : `HTTP ${failure.status}`}`;
  return `Duo load: ${resource}; page error: ${observation.pageError ? "yes" : "no"}`;
}

async function authenticateWithDuoDiagnostics(scope: DuoLoadScope, binding: LoginBinding, context: SystemLoginContext) {
  if (!scope.enabled) return await binding.login(context);
  const observation: DuoLoadObservation = {
    available: scope.attached && scope.active === 0 && !context.page.isClosed(),
    pageError: false,
  };
  if (scope.observation !== undefined) scope.observation.available = false;
  if (scope.active === 0) scope.observation = observation;
  scope.active += 1;
  try {
    return await binding.login(context);
  } catch (error) {
    if (error instanceof BrowserLandingStallError && error.code === "DUO_PROMPT_STALLED") {
      if (context.page.isClosed()) observation.available = false;
      const diagnostic = new Error(describeDuoLoad(observation), { cause: error.cause });
      diagnostic.name = "DuoLoadDiagnostic";
      diagnostic.stack = diagnostic.message;
      error.cause = diagnostic;
    }
    throw error;
  } finally {
    scope.active -= 1;
    if (scope.active === 0) scope.observation = undefined;
  }
}

export function attachBrowserDiagnostics(
  page: Page, clock: Clock, observeEvent: () => Readonly<{ state: "current" | "revoked" }>,
  session: Readonly<{ system: BrowserSystemId; workflowId: WorkflowId }>,
) {
  let active = false;
  let omitted = 0;
  const duo: DuoLoadScope = {
    enabled: session.system === "ucpath" && session.workflowId === "emergency-contact-member",
    attached: true, active: 0, observation: undefined,
  };
  const consoleRows: { kind: string; at: string }[] = [];
  const networkRows: { kind: string; method: string; status?: number; at: string }[] = [];
  const keep = <T>(rows: T[], row: T): boolean => {
    if (observeEvent().state === "revoked") return false;
    if (active && rows.length === 128) omitted++;
    else if (active) rows.push(row);
    return true;
  };
  const consoleMessage = (message: ConsoleMessage) => keep(consoleRows, { kind: message.type(), at: clock.now().toISOString() });
  const pageError = () => {
    if (keep(consoleRows, { kind: "pageerror", at: clock.now().toISOString() })
      && duo.observation?.available === true && isDuoOrigin(URL.parse(page.url()))) duo.observation.pageError = true;
  };
  const requestFailed = (request: Request) => {
    if (keep(networkRows, { kind: "requestfailed", method: request.method(), at: clock.now().toISOString() })) recordDuoFailure(duo.observation, page, request);
  };
  const response = (response: Response) => {
    const status = response.status();
    if (status < 400) return;
    const request = response.request();
    if (keep(networkRows, { kind: "error-response", method: request.method(), status, at: clock.now().toISOString() })) recordDuoFailure(duo.observation, page, request, status);
  };
  page.on("console", consoleMessage); page.on("pageerror", pageError);
  page.on("requestfailed", requestFailed); page.on("response", response);
  return Object.freeze({
    authenticate: (binding: LoginBinding, context: SystemLoginContext) => authenticateWithDuoDiagnostics(duo, binding, context),
    begin() { consoleRows.length = 0; networkRows.length = 0; omitted = 0; active = true; },
    end() { active = false; },
    snapshot(): NonNullable<BrowserScreenshotEvidence["diagnosticAttachments"]> {
      return [{ kind: "console-summary", mediaType: "application/json", sensitivity: "redacted", bytes: new TextEncoder().encode(JSON.stringify({ records: consoleRows, omitted, textOmitted: true })) },
        { kind: "network-summary", mediaType: "application/json", sensitivity: "redacted", bytes: new TextEncoder().encode(JSON.stringify({ records: networkRows, omitted, bodiesHeadersUrlsOmitted: true })) }];
    },
    dispose() {
      active = false;
      duo.attached = false;
      if (duo.observation !== undefined) duo.observation.available = false;
      page.off("console", consoleMessage); page.off("pageerror", pageError); page.off("requestfailed", requestFailed); page.off("response", response);
    },
  });
}
