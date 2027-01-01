import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { ApplicationLifecycleSchema } from "../../src/models/dashboard/application-lifecycle.js";
import { DashboardEnvironmentSchema } from "../../src/models/dashboard/environment.js";
import { PublicProfileStateSchema } from "../../src/models/profiles/public-profile.js";
import { ApplicationCommandRequestSchema, CommandResultSchema } from "../../src/rules/commands/commands.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { assertNoOutstandingShutdownQuit, beginShutdownQuit, ProductionQuitHoldError } from "./production-backup.js";
import { waitForIdleDashboard } from "./release.js";

export const productionOrigin = `http://127.0.0.1:${runtimeProfiles.production.backendPort}`;
export const statePath = "/api/v1/profile/state";
const header = "x-relay-session";

async function request(assertListener: () => void, path: string, session?: string, body?: string) {
  assertListener();
  const response = await fetch(productionOrigin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: productionOrigin, ...(session === undefined ? {} : { [header]: session }),
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
  });
  const opening = path === statePath && session === undefined;
  if (response.redirected || response.headers.has("x-relay-resume") || (!opening && response.headers.has(header))) {
    throw new Error("Unexpected dashboard session response.");
  }
  return response;
}

export function workspaceProof({ profileId, epoch }: { profileId: string; epoch: number }) {
  return createHash("sha256").update(JSON.stringify([profileId, epoch])).digest("hex");
}

export async function activeWorkspace(response: { status: number; json: () => Promise<unknown> }) {
  const state = PublicProfileStateSchema.safeParse(await response.json()).data;
  if (response.status !== 200 || state?.state !== "active") throw new Error("The production workspace is unavailable.");
  return state;
}

export async function openProductionSession(assertListener: () => void) {
  const environment = await request(assertListener, "/api/v1/environment");
  const installed = DashboardEnvironmentSchema.safeParse(await environment.json()).data;
  if (environment.status !== 200 || installed?.profile !== "production") throw new Error("Expected an installed production dashboard.");
  const response = await request(assertListener, statePath);
  const { profileId, epoch } = await activeWorkspace(response);
  const session = response.headers.get(header);
  if (session === null || !/^active\.[a-f0-9]{64}$/u.test(session)) throw new Error("Missing production session.");
  const query = (path: string, body?: string) => request(assertListener, path, session, body);
  const confirm = async () => {
    const current = await activeWorkspace(await query(statePath));
    assertListener();
    if (current.profileId !== profileId || current.epoch !== epoch) throw new Error("The production workspace changed.");
  };
  await confirm();
  return { query, confirm, profileId, epoch, proof: workspaceProof({ profileId, epoch }) };
}

async function attemptQuit(session: Awaited<ReturnType<typeof openProductionSession>>, runtimeGeneration: number,
  confirmBusy: () => Promise<boolean>) {
  const { query, profileId, epoch } = session;
  const command = ApplicationCommandRequestSchema.parse({ family: "application", type: "pause-all-and-quit",
    commandId: randomUUID(), requestedBy: "local-operator", requestedAt: systemClock.now().toISOString(), source: "dashboard",
    target: { runtimeGeneration }, payload: { confirmed: true, targets: [] } });
  const hold = beginShutdownQuit({ profileId, epoch, runtimeGeneration, commandId: command.commandId, requestedAt: command.requestedAt });
  try {
    hold.assertHeld();
    const response = await query("/api/v1/commands", JSON.stringify(command));
    const result = CommandResultSchema.safeParse(await response.json()).data;
    if (result?.commandId !== command.commandId) throw new Error("The dashboard quit reply did not match the request.");
    if (response.status === 200 && result.state === "applied") {
      const [target] = result.affectedTargets;
      if (result.affectedTargets.length === 1 && target?.family === "application" && target.runtimeGeneration === runtimeGeneration) {
        return (assertStopped: () => void) => hold.complete(assertStopped);
      }
    }
    if (response.status !== 422 || result.state !== "rejected" || result.code !== "policy-refused"
      || result.message !== "Active run membership changed; reload before pausing all." || !await confirmBusy()) {
      throw new Error("Dashboard quit was not confirmed.");
    }
    hold.clearRejected();
    return undefined;
  } catch (cause) {
    throw new ProductionQuitHoldError("The attempted quit lacks a proved outcome.", cause);
  }
}

export async function quitIdleDashboard(assertListener: () => void, report: (message: string) => void) {
  assertNoOutstandingShutdownQuit();
  const session = await openProductionSession(assertListener);
  const snapshot = async () => {
    const response = await session.query("/api/v1/application-lifecycle");
    const status = ApplicationLifecycleSchema.safeParse(await response.json()).data;
    if (response.status !== 200 || status?.state !== "ready" || status.quitUnavailable) throw new Error("Dashboard quit is unavailable.");
    return status;
  };
  while (true) {
    const status = await waitForIdleDashboard(snapshot, () => sleep(1000), report);
    await session.confirm();
    const complete = await attemptQuit(session, status.runtimeGeneration, async () => {
      const current = await snapshot();
      await session.confirm();
      return current.runtimeGeneration === status.runtimeGeneration && current.targets.length > 0;
    });
    if (complete !== undefined) return complete;
  }
}
