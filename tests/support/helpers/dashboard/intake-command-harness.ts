import assert from "node:assert/strict";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { CommandExecutor } from "../../../../src/dashboard/app/commands/command-executor.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../../src/dashboard/state/client-context.js";
import { useDashboardCommandBinding } from "../../../../src/dashboard/state/client-context-model.js";
import { useIntakeCommands, type IntakeRequest } from "../../../../src/dashboard/surfaces/intake/intake-command-model.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import { CommandResultSchema, IntakeCommandRequestSchema, type CommandResult } from "../../../../src/rules/commands/commands.js";
import { CommandIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { FIXTURE_BOOTSTRAP } from "../../fixtures/dashboard/fixture-bootstrap.js";
import { FIXTURE_INTAKE_MAPPING, FIXTURE_INTAKE_VALIDATED } from "../../fixtures/dashboard/fixture-intake.js";
import { FIXTURE_DAY_WIRE } from "../../fixtures/dashboard/fixture-queue.js";
import { FixtureCommandBinding } from "./command-binding.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
class MeasurementFreeResizeObserver { observe(): void {} unobserve(): void {} disconnect(): void {} }
Reflect.set(globalThis, "ResizeObserver", MeasurementFreeResizeObserver);
export const ACTOR = LOCAL_OPERATOR_ACTOR_ID;
export const COMMAND_ID = CommandIdSchema.parse("738b193e-2d63-463c-9e7f-9f0691b65820");
export const NOW = "2026-08-03T17:10:00.000Z";
export const FIXTURE_ZONE = FIXTURE_BOOTSTRAP.serverClock.zone;
export function request(before: IntakeSessionWire, command: object): IntakeRequest {
  return IntakeCommandRequestSchema.parse({ commandId: COMMAND_ID, requestedAt: NOW, requestedBy: ACTOR,
    source: "intake-workspace", family: "intake", target: { intakeSessionId: before.intakeSessionId, expectedVersion: before.expectedVersion }, ...command });
}
export function applied(sent: IntakeRequest, runIds: readonly string[] = []): CommandResult {
  return CommandResultSchema.parse({
    state: "applied",
    commandId: sent.commandId,
    affectedTargets: [
      { family: "intake", intakeSessionId: sent.target.intakeSessionId },
      ...runIds.map(runId => ({ family: "run", runId })),
    ],
  });
}
export function clientFor(read: (url: string) => unknown, post?: (sent: IntakeRequest) => unknown, queue = FIXTURE_DAY_WIRE) {
  return createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    let body: unknown;
    if (init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      body = await post?.(IntakeCommandRequestSchema.parse(JSON.parse(init.body)));
    } else {
      body = url.includes("/dashboard?") ? queue : await read(url);
      if (url.includes("/commands/") && typeof body === "object" && body !== null && "intakeSessionId" in body) body = { state: "unavailable" };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  } });
}
export function validated(before = FIXTURE_INTAKE_MAPPING): IntakeSessionWire {
  return IntakeSessionWireSchema.parse({ ...before, state: "validated", expectedVersion: before.expectedVersion + 1, updatedAt: NOW,
    validation: { ...FIXTURE_INTAKE_VALIDATED.validation, state: "validated", validatedAt: NOW, readAt: NOW,
      validRows: 3, unresolvedRows: [], rejected: [], excluded: [] } });
}

let root: Root | undefined;
let host: HTMLElement | undefined;
export async function renderRoot(element: ReactNode): Promise<HTMLElement> {
  if (root === undefined || host === undefined) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  const current = root;
  await act(async () => { current.render(element); });
  return host;
}
export async function unmountRoot(): Promise<void> {
  await act(async () => { root?.unmount(); });
  root = undefined;
  host = undefined;
  document.body.replaceChildren();
}

let captured: CommandExecutor | undefined;
export function capturedExecutor(): CommandExecutor | undefined {
  return captured;
}
function Harness({ client, adopt, capture, sessionId }: {
  sessionId: string;
  client: ReturnType<typeof createDashboardClient>;
  adopt: (session: IntakeSessionWire) => void;
  capture: (value: ReturnType<typeof useIntakeCommands>) => void;
}) {
  captured = useDashboardCommandBinding()?.executor;
  capture(useIntakeCommands(client, sessionId, adopt, () => {}));
  return null;
}
export function UnsubscribedDay({ children, today }: { children: ReactNode; today?: string }) {
  const binding = useDashboardCommandBinding();
  assert.ok(binding);
  return createElement(DashboardCommandBindingProvider, { binding: { ...binding,
    authority: { ...binding.authority, ...(today === undefined ? {} : { today, now: () => `${today}T17:10:00.000Z` }), dayState: { ...binding.authority.dayState, day: { state: "loading" } } } }, children });
}
interface MountOptions { sessionId?: string; actorId?: string; requestKey?: number; visible?: boolean; unsubscribed?: boolean; today?: string }
export async function mount(client: ReturnType<typeof createDashboardClient>, capture: (value: ReturnType<typeof useIntakeCommands>) => void, adopt: (session: IntakeSessionWire) => void,
  { actorId = ACTOR, requestKey = 0, visible = true, unsubscribed = false, today, sessionId = FIXTURE_INTAKE_MAPPING.intakeSessionId }: MountOptions = {}) {
  const harness = createElement(Harness, { client, adopt, capture, sessionId });
  await renderRoot(createElement(DashboardClientProvider, { client, children: createElement(FixtureCommandBinding, { actorId, requestKey,
    children: visible ? (unsubscribed || today !== undefined ? createElement(UnsubscribedDay, { today, children: harness }) : harness) : null }) }));
}
