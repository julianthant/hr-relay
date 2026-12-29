import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import { z } from "zod";
import configuredSources from "../../../../config/dashboard-workflow-sources.json";
import { composeDashboardRuntime } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { ASSISTANT_WORKFLOW_FACTS_PATH, assistantWorkflowFacts } from "../../../../src/backend/assistant/plugins/workflows/facts.js";
import { replyText } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import type { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../../../src/models/config/dashboard-workflow-sources.js";
import { ASSISTANT_FAILURES, AssistantHistoryResultSchema, AssistantInferenceRequestSchema, AssistantM1RespondEnvelopeSchema, type AssistantHistoryOperation, type AssistantM1Request } from "../../../../src/models/dashboard/assistant.js";
import { StorageHealthConcernSchema } from "../../../../src/rules/notifications/notification-triggers.js";
import { healthyRuntimePreflightRunners } from "../../fixtures/preflight-seams.js";
import { createBoundProfileFixture, registerBoundProfile } from "../admission-fixture.js";
import { chatGptFixture } from "../chatgpt-account-fixtures.js";
import type { HoldDependency } from "../interleaving-harness.js";
import { exactHttpFaultLoopDelay } from "./http-route-harness.js";
import { composeWithLogWriter, type DebugRecords } from "./http-route-logs.js";

type Door = { history(operation: AssistantHistoryOperation): Promise<unknown>; respond(request: AssistantM1Request): Promise<unknown> };
export const clientDoor = (client: ReturnType<typeof createDashboardClient>): Door => ({
  history: operation => { if (client.assistantHistoryWrite === undefined) throw new Error('assistant history owner required'); return client.assistantHistoryWrite(operation); },
  respond: request => client.assistantRespond(request) });
export async function send(door: Door, input: Omit<AssistantM1Request, 'conversationId' | 'expectedRevision' | 'messageId'>) {
  const conversationId = randomUUID();
  assert.equal(AssistantHistoryResultSchema.parse(await door.history({ operation: 'create', conversationId, title: 'Chat' })).state, 'saved');
  const envelope = AssistantM1RespondEnvelopeSchema.parse(await door.respond({ conversationId, expectedRevision: 1, messageId: randomUUID(), ...input }));
  assert.equal(envelope.kind, 'result'); if (envelope.kind !== 'result') throw new Error('settled result required');
  const { result } = envelope;
  return result.state === 'answered' ? { state: result.state, text: replyText(result.reply.parts) }
    : { state: 'refused', code: result.reason, message: ASSISTANT_FAILURES[result.reason] };
}

export const AssistantTransportRequestSchema = AssistantInferenceRequestSchema.safeExtend({
  store: z.literal(false), stream: z.literal(true), parallel_tool_calls: z.literal(false),
  include: z.tuple([z.literal("reasoning.encrypted_content")]),
});

export type ServedAssistantFixture = {
  profile: Awaited<ReturnType<typeof createBoundProfileFixture>>;
  context: ReturnType<ReturnType<typeof composeProfileRuntime>['storage']['selectedContext']>;
  transport: Awaited<ReturnType<typeof chatGptFixture>>;
  clock: Awaited<ReturnType<typeof chatGptFixture>>['clock'];
  originalFetch: typeof fetch;
  origin: string;
  post: (path: string, value: unknown) => Promise<unknown>;
  flushLogs: () => Promise<void>;
  debugRecords: DebugRecords;
};

type ServedAssistantOwner = {
  profile?: Awaited<ReturnType<typeof createBoundProfileFixture>>;
  transport?: Awaited<ReturnType<typeof chatGptFixture>>;
  runtime?: ReturnType<typeof composeProfileRuntime>;
  dashboard?: Awaited<ReturnType<typeof composeDashboardRuntime>>;
  fetchProbe?: { mockRestore(): void };
  unsettled: Error;
  primary?: { error: unknown };
  failures: unknown[];
};
let servedAssistantOwner: ServedAssistantOwner | undefined;
type FixtureOptions = {
  body: (fixture: ServedAssistantFixture) => Promise<void>;
  workerProcess?: Parameters<typeof composeDashboardRuntime>[0]["workerProcess"];
  preflightRunnerFactory?: Parameters<typeof composeDashboardRuntime>[0]["preflightRunnerFactory"];
  beforeDashboard?: ((context: ServedAssistantFixture["context"], clock: ServedAssistantFixture["clock"]) => void) | undefined;
  hold?: HoldDependency;
};

const direct: HoldDependency = (_name, dependency) => dependency;

function installFetchProbe(originalFetch: typeof fetch, transport: typeof fetch) {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return originalFetch(input, init);
    return transport(input, init);
  });
}

function copyWorkspaceInputs(workspace: string) {
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(workspace, name));
  const sources = WorkflowSourcePolicySchema.parse(configuredSources);
  const target = join(workspace, ASSISTANT_WORKFLOW_FACTS_PATH);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${assistantWorkflowFacts(DESCRIPTORS.filter(descriptor => servesWorkflowRuns(sources[descriptor.id]))).bytes}\n`);
}

function waitForStorageHealth(context: ServedAssistantFixture["context"]) {
  return vi.waitFor(() => assert.ok(StorageHealthConcernSchema.options.every(concern => concern === "outbox-stalled"
    || context.database.authority.notificationHealth.get(concern) !== undefined)), { timeout: 30_000, interval: 50 });
}

async function serveAssistant(owner: ServedAssistantOwner, options: FixtureOptions, markReady: () => void) {
  const { hold = direct, workerProcess, preflightRunnerFactory = healthyRuntimePreflightRunners, beforeDashboard, body } = options;
  const f = await hold("create profile", createBoundProfileFixture)({ sharedMachine: true });
  owner.profile = f;
  const transport = await hold("create account transport", chatGptFixture)(f.admission);
  owner.transport = transport;
  const originalFetch = globalThis.fetch;
  owner.fetchProbe = installFetchProbe(originalFetch, transport.transport);
  const clock = transport.clock;
  const runtime = composeProfileRuntime({ admission: f.machine, clock, hostFacts: { primaryDisplay: null } });
  owner.runtime = runtime;
  copyWorkspaceInputs(f.workspace);
  const active = runtime.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
  assert.equal(active.state, "active");
  if (active.state !== "active") throw new Error("selected fixture required");
  const context = runtime.storage.selectedContext(active.token);
  registerBoundProfile(context.admission, f.machine);
  const authorization = await hold("sign in", () => context.account.signIn({ usePlan: true }))();
  await hold("account callback", transport.callback)(authorization);
  await hold("authorization completion", () => authorization.completion)();
  beforeDashboard?.(context, clock);
  const { composed: dashboard, flushLogs, debugRecords } = await hold("compose dashboard", () =>
    composeWithLogWriter(f, () => composeDashboardRuntime({ lifetimeLock: f.lifetime, admission: f.machine, profile: { runtime, token: active.token }, repoRoot: f.workspace,
      clock, isolation: rebuildRuntimeIsolation, env: {}, backendPortOverride: 0, frontendPortOverride: 0, preflightRunnerFactory, loopDelay: exactHttpFaultLoopDelay,
      ...(workerProcess === undefined ? {} : { workerProcess }) })))();
  owner.dashboard = dashboard;
  const origin = `http://127.0.0.1:${String(dashboard.port)}`;
  const post = async (path: string, value: unknown): Promise<unknown> => {
    const response = await originalFetch(`${origin}/api/v1/${path}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(value) });
    const responseBody: unknown = await response.json();
    return responseBody;
  };
  markReady();
  await hold("storage health readiness", waitForStorageHealth)(context);
  await body({ profile: f, context, transport, clock, originalFetch, origin, post, flushLogs, debugRecords });
}

async function releaseAssistant(owner: ServedAssistantOwner, hold: HoldDependency) {
  const { runtime, transport, fetchProbe, profile, dashboard } = owner;
  assert.ok(runtime);
  assert.ok(transport);
  assert.ok(fetchProbe);
  assert.ok(profile);
  await hold("close dashboard runtime", () => dashboard === undefined ? runtime.logout.close() : dashboard.stop())();
  registerBoundProfile(profile.admission, profile.machine);
  await hold("close account transport", transport.cleanup)();
  fetchProbe.mockRestore();
  await hold("close profile", () => profile.close())();
  servedAssistantOwner = undefined;
}

async function finishAssistant(owner: ServedAssistantOwner, work: Promise<void>, isReady: () => boolean, hold: HoldDependency) {
  await work;
  const primary = owner.primary;
  if (!isReady()) {
    const error = primary?.error;
    if (error instanceof Error) throw error;
    throw new AggregateError([error], 'Assistant fixture construction failed', { cause: error });
  }
  try { await releaseAssistant(owner, hold); }
  catch (error) { owner.failures.push(error); owner.primary ??= { error }; }
  if (primary !== undefined || owner.failures.length > 0) throw new AggregateError(
    [...(primary === undefined ? [] : [primary.error]), ...owner.failures],
    'Composed assistant fixture failed', { cause: primary === undefined ? owner.failures[0] : primary.error });
}

export function startServedAssistant(options: FixtureOptions): () => Promise<void> {
  if (servedAssistantOwner !== undefined) {
    const error = servedAssistantOwner.primary === undefined ? servedAssistantOwner.unsettled : servedAssistantOwner.primary.error;
    if (error instanceof Error) throw error;
    throw new AggregateError([error], 'Predecessor assistant fixture remains unproved', { cause: error });
  }
  const owner: ServedAssistantOwner = { unsettled: new Error('Predecessor assistant fixture is unsettled'), failures: [] };
  servedAssistantOwner = owner;
  let ready = false;
  const work = serveAssistant(owner, options, () => { ready = true; }).catch((error: unknown) => { owner.primary = { error }; });
  let finishing: Promise<void> | undefined;
  return () => finishing ??= finishAssistant(owner, work, () => ready, options.hold ?? direct);
}

export async function withServedAssistant(body: FixtureOptions["body"], workerProcess?: FixtureOptions["workerProcess"],
  preflightRunnerFactory?: FixtureOptions["preflightRunnerFactory"], beforeDashboard?: FixtureOptions["beforeDashboard"]) {
  await startServedAssistant({ body, workerProcess, preflightRunnerFactory, beforeDashboard })();
}
