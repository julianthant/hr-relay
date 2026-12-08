import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { onTestFinished, vi } from "vitest";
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
import { BOUND_FIXTURE_SIGN_IN, createBoundProfileFixture } from "../admission-fixture.js";
import { chatGptFixture } from "../chatgpt-account-fixtures.js";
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
  released?: Promise<void>;
};
let servedAssistantOwner: ServedAssistantOwner | undefined;

async function closeServedAssistant(owner: ServedAssistantOwner) {
  try {
    assert.ok(owner.runtime);
    assert.ok(owner.transport);
    assert.ok(owner.fetchProbe);
    assert.ok(owner.profile);
    if (owner.dashboard !== undefined) await owner.dashboard.stop(); else await owner.runtime.logout.close();
    await owner.transport.cleanup();
    owner.fetchProbe.mockRestore();
    await owner.profile.close();
    servedAssistantOwner = undefined;
  } catch (error) { owner.failures.push(error); owner.primary ??= { error }; }
}

const releaseServedAssistant = (owner: ServedAssistantOwner) => owner.released ??= closeServedAssistant(owner);

async function releaseAbandonedAssistant(owner: ServedAssistantOwner) {
  if (owner.released !== undefined) return;
  await releaseServedAssistant(owner);
  if (owner.failures.length > 0) throw new AggregateError(owner.failures, 'Abandoned assistant fixture failed to close');
}

export async function withServedAssistant(body: (fixture: ServedAssistantFixture) => Promise<void>,
  workerProcess?: Parameters<typeof composeDashboardRuntime>[0]["workerProcess"],
  preflightRunnerFactory: Parameters<typeof composeDashboardRuntime>[0]["preflightRunnerFactory"] = healthyRuntimePreflightRunners,
  beforeDashboard?: (context: ServedAssistantFixture["context"], clock: ServedAssistantFixture["clock"]) => void) {
  if (servedAssistantOwner !== undefined) {
    const error = servedAssistantOwner.primary === undefined ? servedAssistantOwner.unsettled : servedAssistantOwner.primary.error;
    if (error instanceof Error) throw error;
    throw new AggregateError([error], 'Predecessor assistant fixture remains unproved', { cause: error });
  }
  const owner: ServedAssistantOwner = { unsettled: new Error('Predecessor assistant fixture is unsettled'), failures: [] };
  servedAssistantOwner = owner;
  let ready = false;
  let primary: { error: unknown } | undefined;
  try {
    const f = await createBoundProfileFixture();
    owner.profile = f;
    const transport = await chatGptFixture(f.admission);
    owner.transport = transport;
    const originalFetch = globalThis.fetch;
    const fetchProbe = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return originalFetch(input, init);
    return transport.transport(input, init);
  });
    owner.fetchProbe = fetchProbe;
    const clock = transport.clock;
    const runtime = composeProfileRuntime({ admission: f.machine, clock, hostFacts: { primaryDisplay: null } });
    owner.runtime = runtime;
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
    const sources = WorkflowSourcePolicySchema.parse(configuredSources);
    const target = join(f.workspace, ASSISTANT_WORKFLOW_FACTS_PATH);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${assistantWorkflowFacts(DESCRIPTORS.filter(descriptor => servesWorkflowRuns(sources[descriptor.id]))).bytes}\n`);
    const active = runtime.storage.session.signIn({ ...BOUND_FIXTURE_SIGN_IN, at: clock.now().toISOString() });
    assert.equal(active.state, "active"); if (active.state !== "active") throw new Error("selected fixture required");
    const context = runtime.storage.selectedContext(active.token);
    const authorization = await context.account.signIn({ usePlan: true }); await transport.callback(authorization); await authorization.completion;
    beforeDashboard?.(context, clock);
    const { composed: dashboard, flushLogs, debugRecords } = await composeWithLogWriter(f, () => composeDashboardRuntime({ lifetimeLock: f.lifetime, admission: f.machine, profile: { runtime, token: active.token }, repoRoot: f.workspace,
      clock, isolation: rebuildRuntimeIsolation, env: {}, backendPortOverride: 0, frontendPortOverride: 0, preflightRunnerFactory, loopDelay: exactHttpFaultLoopDelay,
      ...(workerProcess === undefined ? {} : { workerProcess }) }));
    owner.dashboard = dashboard;
    const origin = `http://127.0.0.1:${String(dashboard.port)}`;
    const post = async (path: string, value: unknown): Promise<unknown> => {
      const response = await originalFetch(`${origin}/api/v1/${path}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(value) });
      const body: unknown = await response.json(); return body;
    };

    ready = true;
    onTestFinished(() => releaseAbandonedAssistant(owner));
    await vi.waitFor(() => assert.ok(StorageHealthConcernSchema.options.every(concern => concern === "outbox-stalled"
      || context.database.authority.notificationHealth.get(concern) !== undefined)), { timeout: 30_000, interval: 50 });
    await body({ profile: f, context, transport, clock, originalFetch, origin, post, flushLogs, debugRecords });
  } catch (error) { primary = { error }; owner.primary = primary; }
  if (!ready) {
    const error = primary?.error;
    if (error instanceof Error) throw error;
    throw new AggregateError([error], 'Assistant fixture construction failed', { cause: error });
  }
  await releaseServedAssistant(owner);
  if (primary !== undefined || owner.failures.length > 0) throw new AggregateError(
    [...(primary === undefined ? [] : [primary.error]), ...owner.failures],
    'Composed assistant fixture failed', { cause: primary === undefined ? owner.failures[0] : primary.error });
}
