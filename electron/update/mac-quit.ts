import { randomUUID } from "node:crypto";
import { ApplicationLifecycleSchema } from "../../src/models/dashboard/application-lifecycle.js";
import { CommandResultSchema } from "../../src/rules/commands/command-records.js";
import { ApplicationCommandRequestSchema } from "../../src/rules/commands/families/application.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../src/rules/identity/ids.js";
import { systemClock } from "../../src/rules/time/clock.js";

type FetchLocal = (url: string, options: RequestInit) => Promise<Response>;

export async function requestIdleMacQuit({ origin, credential, fetchLocal = fetch }: {
  origin: string;
  credential: string;
  fetchLocal?: FetchLocal;
}): Promise<boolean> {
  const signal = AbortSignal.timeout(5_000);
  const headers = { "x-relay-session": credential };
  const response = await fetchLocal(`${origin}/api/v1/application-lifecycle`, { headers, signal, redirect: "error" });
  if (!response.ok) return false;
  const lifecycle = ApplicationLifecycleSchema.parse(await response.json());
  if (lifecycle.targets.length !== 0 || lifecycle.state !== "ready") return false;

  // The quit command checks exact run membership and closes admission in the same transaction.
  const command = ApplicationCommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: systemClock.now().toISOString(),
    requestedBy: LOCAL_OPERATOR_ACTOR_ID, source: "dashboard", family: "application", type: "pause-all-and-quit",
    target: { runtimeGeneration: lifecycle.runtimeGeneration }, payload: { targets: [], confirmed: true } });
  const applied = await fetchLocal(`${origin}/api/v1/commands`, { method: "POST", signal, redirect: "error",
    headers: { ...headers, origin, "content-type": "application/json" }, body: JSON.stringify(command) });
  if (!applied.ok) return false;
  const result = CommandResultSchema.parse(await applied.json());
  return result.state === "applied" && result.commandId === command.commandId && result.affectedTargets.length === 1
    && result.affectedTargets[0].family === "application" && result.affectedTargets[0].runtimeGeneration === lifecycle.runtimeGeneration;
}
