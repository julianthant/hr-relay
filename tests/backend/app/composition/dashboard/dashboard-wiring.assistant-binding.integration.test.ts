import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import type { z } from "zod";
import configuredSources from "../../../../../config/dashboard-workflow-sources.json";
import type * as assistantModule from "../../../../../src/backend/app/composition/dashboard/assistant.js";
import type * as httpServerModule from "../../../../../src/backend/transports/http/http-server.js";
import { runtimeProfile } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { DESCRIPTORS } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { ASSISTANT_WORKFLOW_FACTS_PATH, assistantWorkflowFacts } from "../../../../../src/backend/assistant/plugins/workflows/facts.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../../../../src/models/config/dashboard-workflow-sources.js";
import { ASSISTANT_PROVIDER_EFFORTS } from "../../../../../src/models/config/assistant-model-preference.js";
import { ASSISTANT_CHAT_TTL_MS, ASSISTANT_FAILURES, AssistantModelPreferenceViewSchema } from "../../../../../src/models/dashboard/assistant.js";
import { openReadOnlyDatabase } from "../../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { CommandResultSchema } from "../../../../../src/rules/commands/commands.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { EXECUTOR_EID } from "../../../../support/helpers/phase1f-executor-harness.js";
import { WRITE_FIXTURE_EID } from "../../../../support/fixtures/write-sequencer-contracts.js";
import { ScriptedWorkerChild } from "../../../../support/helpers/backend/fake-worker-port.js";
import { AssistantTransportRequestSchema, clientDoor, send, withServedAssistant, type ServedAssistantFixture } from "../../../../support/helpers/backend/served-assistant.js";

type ComposeOptions = Parameters<typeof assistantModule.composeAssistant>[0];
const probe = vi.hoisted(() => {
  const state = { events: [] as string[], options: undefined as ComposeOptions | undefined, onMount: undefined as (() => void) | undefined,
    watchTimers: () => 0, seenWatchTimers: 0 };
  const mark = (event: string) => {
    for (const total = state.watchTimers(); state.seenWatchTimers < total; state.seenWatchTimers++) state.events.push("watch-timer");
    state.events.push(event);
  };
  return Object.assign(state, { mark });
});

vi.mock("../../../../../src/backend/app/composition/dashboard/assistant.js", async importOriginal => {
  const actual = await importOriginal<typeof assistantModule>();
  return { ...actual,
    startAssistantHistoryCleanup: (...args: Parameters<typeof actual.startAssistantHistoryCleanup>) => {
      probe.mark("history-timer");
      return actual.startAssistantHistoryCleanup(...args);
    },
    composeAssistant: (options: ComposeOptions) => {
      probe.options = options;
      const composed = actual.composeAssistant(options), { assistant, chains, watcher } = composed;
      return Object.freeze({ ...composed,
        assistant: Object.freeze({ ...assistant, resumeQueuedTurns: () => { probe.mark("resume"); assistant.resumeQueuedTurns(); } }),
        chains: chains === undefined ? undefined : Object.freeze({ ...chains, settleInterrupted: () => { probe.mark("chains-settled"); chains.settleInterrupted(); } }),
        watcher: watcher === undefined ? undefined : Object.freeze({ ...watcher, reconcile: () => { probe.mark("watch-reconcile"); watcher.reconcile(); } }) });
    } };
});

vi.mock("../../../../../src/backend/transports/http/http-server.js", async importOriginal => {
  const actual = await importOriginal<typeof httpServerModule>();
  return { ...actual, startDashboardHttpServer: async (deps: Parameters<typeof actual.startDashboardHttpServer>[0]) => {
    probe.mark("mount");
    probe.onMount?.();
    const server = await actual.startDashboardHttpServer(deps);
    probe.mark("mounted");
    return server;
  } };
});

function resetProbe() {
  probe.events.length = 0;
  probe.options = undefined;
  probe.onMount = undefined;
  probe.watchTimers = () => 0;
  probe.seenWatchTimers = 0;
}

function composedOptions(): ComposeOptions {
  assert.ok(probe.options, "the dashboard composes the assistant");
  return probe.options;
}

const registeredWorkflows = () => {
  const sources = WorkflowSourcePolicySchema.parse(configuredSources);
  return DESCRIPTORS.filter(descriptor => servesWorkflowRuns(sources[descriptor.id]));
};

function answerWith(transport: ServedAssistantFixture["transport"], requests: z.infer<typeof AssistantTransportRequestSchema>[]) {
  transport.setResponse(init => {
    if (typeof init.body !== "string") throw new Error("synthetic request body required");
    const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
    requests.push(request);
    const output = [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Noted." }] }];
    return new Response(completedResponseStream(output, request.model, `resp_${String(requests.length)}`), { headers: { "Content-Type": "text/event-stream" } });
  });
}

function conversationStored(context: ServedAssistantFixture["context"], conversationId: string): boolean {
  const path = join(context.admission.stateRoot, "state.db");
  context.admission.checks.assertReadOnlyAuthorityDatabase(path);
  using database = openReadOnlyDatabase(path, 250);
  return database.prepare("SELECT 1 FROM assistant_conversations WHERE id=?").get(conversationId) !== undefined;
}

function promptedWorkflows(request: z.infer<typeof AssistantTransportRequestSchema>): string[] {
  const developer = request.input.find(item => "role" in item && item.role === "developer");
  assert.ok(developer && "content" in developer && typeof developer.content === "string", "the turn carries a developer prompt");
  const [, list = ""] = developer.content.split("Served workflows (use describe_workflow for details):\n");
  return [...list.matchAll(/^- ([a-z0-9-]+): /gmu)].map(match => match[1] ?? "").sort();
}

it("limits starts and prompts to workflows listed for the profile and pins facts after the first good read", async () => {
  resetProbe();
  await withServedAssistant(async ({ profile, transport, origin }) => {
    const options = composedOptions(), registered = registeredWorkflows();
    const developmentOnly = new Set(["work-study", "onbase-import", "comp-update"]);
    const served = registered.map(descriptor => descriptor.id)
      .filter(id => runtimeProfile === "development" || !developmentOnly.has(id)).sort();
    for (const id of DESCRIPTORS.map(descriptor => descriptor.id)) assert.equal(options.starts.served(id), served.includes(id), id);
    const door = clientDoor(createDashboardClient({ baseUrl: origin })), requests: z.infer<typeof AssistantTransportRequestSchema>[] = [];
    answerWith(transport, requests);
    const facts = join(profile.workspace, ASSISTANT_WORKFLOW_FACTS_PATH);
    const stored = `${assistantWorkflowFacts(registered).bytes}\n`;
    writeFileSync(facts, "{}\n");
    assert.deepEqual(await send(door, { message: "What can you run?" }), { state: "refused", code: "ASSISTANT_CONTEXT_UNAVAILABLE", message: ASSISTANT_FAILURES.ASSISTANT_CONTEXT_UNAVAILABLE });
    assert.equal(requests.length, 0);
    writeFileSync(facts, stored);
    assert.deepEqual(await send(door, { message: "What can you run?" }), { state: "answered", text: "Noted." });
    assert.deepEqual(promptedWorkflows(requests[0] ?? assert.fail("first request")), served);
    writeFileSync(facts, "{}\n");
    assert.deepEqual(await send(door, { message: "And now?" }), { state: "answered", text: "Noted." });
    assert.deepEqual(promptedWorkflows(requests[1] ?? assert.fail("second request")), served);
  });
});

it("sends the selected model and effort, records the profile epoch and refuses a preference for another epoch", async () => {
  resetProbe();
  await withServedAssistant(async ({ context, transport, clock, origin, originalFetch, post }) => {
    transport.setModels({ models: [{ slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" },
      { slug: "gpt-6.1-terra", display_name: "GPT-6.1 Terra", visibility: "list" }] });
    const read = async () => AssistantModelPreferenceViewSchema.parse(await (await originalFetch(`${origin}/api/v1/assistant/model-preference`)).json());
    const view = await read();
    assert.deepEqual({ profileId: view.profileId, epoch: view.epoch }, { profileId: context.admission.profileBinding.profileId, epoch: context.profileEpoch });
    assert.notEqual(view.preference.slug, "gpt-6.1-terra");
    const preference = { slug: "gpt-6.1-terra", effort: view.preference.effort === "high" ? "light" as const : "high" as const };
    const command = { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
      source: "dashboard-assistant-model-preference", family: "assistant-model-preference", type: "set-assistant-model-preference",
      target: { profileId: view.profileId, epoch: view.epoch, expectedRevision: view.revision }, payload: preference };
    assert.equal(CommandResultSchema.parse(await post("commands", command)).state, "applied");

    const requests: z.infer<typeof AssistantTransportRequestSchema>[] = [];
    answerWith(transport, requests);
    const client = createDashboardClient({ baseUrl: origin }), conversationId = randomUUID();
    await client.assistantHistoryWrite?.({ operation: "create", conversationId, title: "Chat" });
    await client.assistantRespond({ conversationId, expectedRevision: 1, messageId: randomUUID(), message: "Hello" });
    assert.equal(requests.length, 1);
    assert.deepEqual({ model: requests[0]?.model, effort: requests[0]?.reasoning.effort },
      { model: "gpt-6.1-terra", effort: ASSISTANT_PROVIDER_EFFORTS[preference.effort] });
    const messages = context.database.authority.assistantHistory.conversation(conversationId, clock.now().toISOString())?.messages ?? [];
    const accepted = messages.map(message => message.payload.recording).find(recording => recording.kind === "accepted-turn");
    assert.ok(accepted?.kind === "accepted-turn", JSON.stringify(messages));
    assert.equal(accepted.acceptedTurn.epoch, context.profileEpoch);

    const changed = await read();
    const stale = { ...command, commandId: randomUUID(), target: { ...command.target, epoch: view.epoch + 1, expectedRevision: changed.revision },
      payload: view.preference };
    const response = await originalFetch(`${origin}/api/v1/commands`, { method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(stale) });
    assert.doesNotMatch(await response.text(), /"state":"applied"/u);
    assert.equal(context.database.authority.commands.get(stale.commandId), undefined);
    assert.deepEqual(await read(), changed);
  });
});

async function startPlannedRun(origin: string, post: ServedAssistantFixture["post"], clock: ServedAssistantFixture["clock"], emplId: string) {
  const workflowId = "person-lookup";
  const plan = await createDashboardClient({ baseUrl: origin }).submitStartPlan({ workflowId, submissions: [{ emplId }], dryRun: false,
    browserMode: "headless", captureBrowserScreenshots: false });
  assert.deepEqual({ planned: plan.planned.length, refused: plan.refused }, { planned: 1, refused: [] });
  const commandId = randomUUID();
  const started = CommandResultSchema.parse(await post("commands", { family: "start", type: "start-run", commandId, requestedAt: clock.now().toISOString(),
    requestedBy: LOCAL_OPERATOR_ACTOR_ID, source: "dashboard", target: { workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion },
    payload: plan.fingerprints }));
  assert.ok(started.state === "applied", JSON.stringify(started));
  const runIds = started.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : []);
  assert.equal(runIds.length, 1);
  return { commandId, startPlanId: plan.startPlanId, runIds };
}

let lastPid = 7002;
const nextPid = () => { lastPid += 1; return lastPid; };

it("excludes a start's own runs from the duplicate guard only for the command that consumed its plan", async () => {
  resetProbe();
  await withServedAssistant(async ({ clock, origin, post }) => {
    const { guard } = composedOptions().starts, workflowId = "person-lookup";
    const own = await startPlannedRun(origin, post, clock, EXECUTOR_EID);
    const other = await startPlannedRun(origin, post, clock, WRITE_FIXTURE_EID);
    const both = [...own.runIds, ...other.runIds].sort();
    const listed = (applying?: { commandId: string; startPlanId: string }) => guard.runs(workflowId, applying)
      .map(row => row.envelope.runId).filter(id => both.includes(id)).sort();
    assert.deepEqual(listed(), both);
    assert.deepEqual(listed({ commandId: randomUUID(), startPlanId: own.startPlanId }), both);
    assert.deepEqual(listed({ commandId: own.commandId, startPlanId: other.startPlanId }), both);
    assert.deepEqual(listed({ commandId: own.commandId, startPlanId: own.startPlanId }), other.runIds);
  }, { spawn: request => new ScriptedWorkerChild(nextPid(), request, { ready: false, exitOnStop: true, reply: () => ({ state: "done", result: null }) }) });
});

it("settles interrupted sends and reclaims expired chats before mount, starts both timers after mount completes, then resumes queued turns and polls watches", async () => {
  resetProbe();
  const intervals = vi.spyOn(globalThis, "setInterval");
  probe.watchTimers = () => intervals.mock.calls.filter(([callback, ms]) => ms === 1000 && callback.toString().includes("reconcileWatches")).length;
  const interrupted = randomUUID(), expired = randomUUID();
  const atMount: { delivery?: string; expiredPresent?: boolean; events?: string[] } = {};
  try {
    await withServedAssistant(async ({ context, origin }) => {
      assert.deepEqual(atMount, { delivery: "delivery-unknown", expiredPresent: false, events: ["chains-settled", "watch-reconcile", "mount"] });
      assert.deepEqual(probe.events.slice(0, 7), ["chains-settled", "watch-reconcile", "mount", "mounted", "history-timer", "watch-timer", "resume"]);
      const reconciled = () => probe.events.filter(event => event === "watch-reconcile").length, before = reconciled();
      await createDashboardClient({ baseUrl: origin }).assistantHistoryWrite?.({ operation: "create", conversationId: randomUUID(), title: "Chat" });
      await vi.waitFor(() => assert.ok(reconciled() > before), { timeout: 5_000, interval: 50 });
      assert.equal(conversationStored(context, expired), false);
    }, undefined, undefined, (context, clock) => {
      context.database.bindAssistantEpoch(() => context.profileEpoch);
      const history = context.database.authority.assistantHistory, now = clock.now().toISOString();
      assert.equal(history.apply({ operation: "create", conversationId: interrupted, title: "Chat" }, now).state, "saved");
      assert.equal(history.accept({ conversationId: interrupted, expectedRevision: 1, messageId: randomUUID(), text: "Explain", modelText: "Explain",
        subjectRef: null, attachments: [], proposalAnswer: null, now }).state, "accepted");
      const old = new Date(clock.now().getTime() - ASSISTANT_CHAT_TTL_MS - 60_000).toISOString();
      assert.equal(history.apply({ operation: "create", conversationId: expired, title: "Old" }, old).state, "saved");
      assert.equal(conversationStored(context, expired), true);
      probe.onMount = () => {
        const at = clock.now().toISOString();
        atMount.delivery = history.conversation(interrupted, at)?.messages[0]?.delivery;
        atMount.expiredPresent = conversationStored(context, expired);
        atMount.events = [...probe.events];
      };
    });
  } finally { intervals.mockRestore(); }
});
