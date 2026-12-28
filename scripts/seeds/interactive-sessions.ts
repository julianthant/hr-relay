import { randomUUID } from "node:crypto";
import type { MonotonicDeadlineScheduler } from "../../src/backend/runtime/scheduling/deadline-scheduler.js";
import { createTimeoutDeadlineScheduler } from "../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { BrowserSessionIdSchema, type BrowserSessionId, type BrowserSystemId } from "../../src/rules/identity/ids.js";
import type { Clock } from "../../src/rules/time/clock.js";
import type { BrowserAuthenticationHandle, BrowserScreenshotEvidence, WorkerBrowserResource, WorkerBrowserSessionFactory } from "../../src/workflow-kit/session.js";
import { crmPreviewDriver, ucpathPreviewDriver } from "./interactive-drivers.js";
import { previewWait, SAMPLE_PACE_MS, type PreviewWait } from "./interactive-pacing.js";
import { alternatingFailures, type FailsThisTime } from "./interactive-scratch.js";
import { sampleScreenshot } from "./interactive-screenshot.js";

type InteractiveSessionOptions = Readonly<{ clock: Clock; signal: AbortSignal; workflowId: string; workspace: string }>;
type OpenInput = Parameters<WorkerBrowserSessionFactory["open"]>[0];
type PreviewContext = InteractiveSessionOptions & Readonly<{
  wait: PreviewWait;
  failsThisTime: FailsThisTime;
  page: ReturnType<typeof sampleScreenshot>;
}>;
type PreviewSession = Readonly<{ system: "ucpath" | "crm"; sessionId: BrowserSessionId; closing: AbortController; live: AbortSignal }>;

function supportedSystem(system: BrowserSystemId): PreviewSession["system"] {
  if (system === "ucpath" || system === "crm") return system;
  throw new Error(`The seeded sessions do not support ${system}.`);
}

function requireSupported(context: PreviewContext, input: OpenInput): PreviewSession["system"] {
  const system = supportedSystem(input.system);
  if (input.workflowId !== context.workflowId) throw new Error(`The seeded sessions do not support ${input.workflowId}.`);
  if (input.acceptDownloads || input.exclusive) throw new Error("The seeded sessions do not support downloads or exclusive use.");
  return system;
}

function authentication({ wait }: PreviewContext, { system, live }: PreviewSession): BrowserAuthenticationHandle {
  return {
    async authenticate(requested, { signal }) {
      if (requested !== system) throw new Error(`The seeded ${system} session cannot sign in to ${requested}.`);
      await wait(SAMPLE_PACE_MS.signIn, signal === undefined ? live : AbortSignal.any([live, signal]));
      return "logged-in";
    },
  };
}

function screenshot({ clock, page }: PreviewContext, { sessionId, closing }: PreviewSession): BrowserScreenshotEvidence {
  const evidence = { sessionId, pageVersion: 1, observedAt: clock.now().toISOString() };
  return closing.signal.aborted ? { ...evidence, state: "unavailable", reason: "page-closed" } : { ...evidence, state: "available", ...page };
}

async function close({ signal, wait }: PreviewContext, { system, sessionId, closing }: PreviewSession) {
  closing.abort(new Error(`The seeded ${system} session closed.`));
  try {
    await wait(SAMPLE_PACE_MS.close, signal);
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return { sessionId, system, pagesClosed: true, contextClosed: true } as const;
}

async function open(context: PreviewContext, input: OpenInput): Promise<WorkerBrowserResource> {
  const system = requireSupported(context, input);
  await context.wait(SAMPLE_PACE_MS.open, AbortSignal.any([context.signal, input.signal]));
  const closing = new AbortController();
  const live = AbortSignal.any([context.signal, closing.signal]);
  const session: PreviewSession = { system, sessionId: BrowserSessionIdSchema.parse(randomUUID()), closing, live };
  const drive = { ucpath: ucpathPreviewDriver, crm: crmPreviewDriver }[system];
  return {
    sessionId: session.sessionId,
    system,
    ...(input.instance === undefined ? {} : { instance: input.instance }),
    configFingerprint: input.configFingerprint,
    signInFingerprint: input.configFingerprint,
    ...(input.browserMode === undefined ? {} : { browserMode: input.browserMode }),
    profileRevision: 1,
    acceptDownloads: false,
    exclusive: false,
    authentication: authentication(context, session),
    driver: drive({ wait: context.wait, failsThisTime: context.failsThisTime, live }),
    screenshot: async () => screenshot(context, session),
    reset: async ({ signal }) => { AbortSignal.any([live, signal]).throwIfAborted(); },
    close: () => close(context, session),
  };
}

export function interactiveSessionFactory(options: InteractiveSessionOptions, scheduler: MonotonicDeadlineScheduler): WorkerBrowserSessionFactory {
  if (options.workflowId !== "person-lookup") throw new Error("The seeded sessions support Person Lookup only.");
  const context: PreviewContext = {
    ...options, wait: previewWait(options.clock, scheduler), failsThisTime: alternatingFailures(options.workspace), page: sampleScreenshot(),
  };
  return Object.freeze({
    async probeProfile({ system, signal }) {
      supportedSystem(system);
      AbortSignal.any([options.signal, signal]).throwIfAborted();
    },
    open: input => open(context, input),
  } satisfies WorkerBrowserSessionFactory);
}

export function createInteractiveSessions(options: InteractiveSessionOptions): WorkerBrowserSessionFactory {
  return interactiveSessionFactory(options, createTimeoutDeadlineScheduler(options.clock));
}
