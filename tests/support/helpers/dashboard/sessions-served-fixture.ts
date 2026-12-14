import { servedFixtureSources } from "./mock-world/workflow-composition.js";
import { FIXTURE_START_PICKER_BOOTSTRAP as SERVED_CATALOG_BOOTSTRAP } from "./mock-world/fixture-start.js";
import { launchWorkflows as launchServedWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows as parseServedWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog as buildServedCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { act, createElement, type ComponentProps } from "react";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { SessionPanel } from "./sessions-host.js";
import assert from "node:assert/strict";
import { vi } from "vitest";
import { createDashboardClient, createRowStore } from "../../../../src/dashboard/client/index.js";
import { CommandExecutor, type CommandExecutionScope } from "../../../../src/dashboard/app/commands/command-executor.js";
import { createSessionPreviewPort } from "../../../../src/dashboard/surfaces/sessions/session-preview-port.js";
import type { SessionCommandBinding } from "../../../../src/dashboard/surfaces/sessions/session-preview-contract.js";
import { CommandRequestSchema, CommandResultSchema, type CommandRequest } from "../../../../src/rules/commands/commands.js";
import { DashboardDayWireSchema, type DashboardDayWire } from "../../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY_WIRE, FIXTURE_NOW, uuidOf } from "./mock-world/fixture-day.js";

const SERVED_FIXTURE = launchServedWorkflows(parseServedWorkflows(SERVED_CATALOG_BOOTSTRAP.workflows));
const SERVED_CATALOG = buildServedCatalog(SERVED_FIXTURE, servedFixtureSources(SERVED_FIXTURE));

export async function settled(check: () => void) { await vi.waitFor(async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); check(); }, { timeout: 4000, interval: 20 }); }

export function SessionPanelWithToasts(props: ComponentProps<typeof SessionPanel>) {
  return createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(SessionPanel, props)));
}

export const catalog = SERVED_CATALOG;
export const now = FIXTURE_NOW;

export const WORKER_ENTRY = 'article, li[aria-label*=" · "]';
export const LIFETIME = uuidOf(7001), NEXT_LIFETIME = uuidOf(7002);
export function basis(lifetimeId: string | null, version = 0) {
  return { basis: { state: "present", value: { lifetimeId, version } } } as const;
}
export function dayWith(count = 1): DashboardDayWire {
  const base = FIXTURE_DAY_WIRE;
  assert.equal(base.workerAuthority.state, "present");
  if (base.workerAuthority.state !== "present") throw new Error("fixture authority");
  return DashboardDayWireSchema.parse({ ...base, workerPools: count === 0 ? [] : [{ workflowId: "person-lookup", desiredWorkers: count, version: 1, plannedBy: "local-operator", plannedAt: now }],
    workerAuthority: { state: "present", members: base.workerAuthority.members.slice(0, count).map(slot => ({ ...slot, paused: false })) },
    workerCards: base.workerCards.slice(0, count).map(card => ({ ...card, state: "idle", directive: "run", browsers: [{ sessionId: uuidOf(9300), system: "ucpath", openedAt: now }], currentRun: { state: "absent", reason: "no current run" },
      controls: basis(LIFETIME) })) });
}
export function applied(command: CommandRequest) {
  const affectedTargets = command.family === "worker-browser" && command.type === "plan-worker-count" ? [{ family: "worker-pool", workflowId: command.target.workflowId }]
    : "workerId" in command.target ? [{ family: "worker-browser", workerId: command.target.workerId }] : [];
  return CommandResultSchema.parse({ state: "applied", commandId: command.commandId, affectedTargets });
}

export function effectOf(day: DashboardDayWire, command: CommandRequest): DashboardDayWire {
  assert(command.family === "worker-browser");
  if (command.type === "plan-worker-count") {
    const base = FIXTURE_DAY_WIRE; assert(base.workerAuthority.state === "present");
    const desired = command.payload.desiredWorkers;
    return DashboardDayWireSchema.parse({ ...day, workerAuthority: { state: "present", members: base.workerAuthority.members.slice(0, desired) },
      workerCards: base.workerCards.slice(0, desired).map(card => ({ ...card, directive: "run", controls: basis(LIFETIME) })),
      workerPools: [{ workflowId: command.target.workflowId, desiredWorkers: desired, version: command.target.expectedVersion + 1, plannedBy: "local-operator", plannedAt: now }] });
  }
  if (command.type === "remove-worker") return DashboardDayWireSchema.parse({ ...day, workerPools: day.workerPools.map(pool => pool.workflowId === command.target.workflowId
    ? { ...pool, desiredWorkers: pool.desiredWorkers - 1, version: pool.version + 1 } : pool),
    workerAuthority: { state: "present", members: day.workerAuthority.members.filter(member => member.workerId !== command.target.workerId) },
    workerCards: day.workerCards.filter(card => card.workerId !== command.target.workerId) });
  const workerId = command.type === "spawn-worker" ? command.payload.workerId : command.target.workerId;
  return DashboardDayWireSchema.parse({ ...day, workerCards: day.workerCards.map(card => card.workerId !== workerId ? card
    : command.type === "pause-worker" ? { ...card, directive: "pause" } : command.type === "resume-worker" ? { ...card, directive: "run" }
    : command.type === "stop-worker" || command.type === "retry-worker" ? { ...card, controls: basis(NEXT_LIFETIME) } : card) });
}
export function harness(initial = dayWith()) {
  let day = initial; const sent: CommandRequest[] = []; const gets: string[] = []; let audit: unknown = { state: "unavailable" }; let auditFor: ((commandId: string, signal?: AbortSignal | null) => unknown) | undefined;
  let read: (snapshot: DashboardDayWire, signal?: AbortSignal | null) => DashboardDayWire | Promise<DashboardDayWire> = snapshot => snapshot;
  let effect: (command: CommandRequest) => unknown = command => { day = effectOf(day, command); return applied(command); };
  const client = createDashboardClient({ baseUrl: "http://sessions.test", fetchImpl: async (url, init) => {
    if (init?.method === "POST") { assert.equal(typeof init.body, "string");
      if (typeof init.body !== "string") throw new Error("JSON body missing");
      const command = CommandRequestSchema.parse(JSON.parse(init.body)); sent.push(command);
      const reply = await effect(command); return reply instanceof Response ? reply : Response.json(reply); }
    if (String(url).includes("/api/v1/worker-commands/")) return Response.json(auditFor ? await auditFor(String(url).split("/").pop() ?? "", init?.signal) : audit);
    gets.push(String(url)); return Response.json(await read(day, init?.signal));
  } });
  let scope: CommandExecutionScope = { actorId: "local-operator", client, authority: {}, dayRequest: {} };
  const executor = new CommandExecutor(() => scope);
  const binding = (): SessionCommandBinding => ({ client, executor, scope, day: day.day, now: () => now,
    dayState: { rows: createRowStore(), queueRowRevision: () => undefined, subscribeQueueRows: () => () => undefined, subscribePublications: () => { throw new Error("fixture publications are not served"); }, request: scope.dayRequest, day: { state: "loaded", value: day }, connection: { state: "connecting" }, refresh() {} } });
  const port = createSessionPreviewPort(() => ({ binding: binding(), catalog }));
  return { port, client, executor, sent, gets, binding, day: () => day, setDay: (next: DashboardDayWire) => { day = next; }, setRead: (next: typeof read) => { read = next; },
    effect: (next: typeof effect) => { effect = next; }, audit: (next: unknown) => { audit = next; auditFor = undefined; }, auditBy: (next: (commandId: string, signal?: AbortSignal | null) => unknown) => { auditFor = next; }, scope: () => scope, setScope: (next: CommandExecutionScope) => { scope = next; } };
}
