import type { NotificationPark } from "../../models/notifications/notifications.js";
import type { RunLifecycle } from "../../models/run/record.js";

type RunParkIntent = Readonly<{ status: string; writeIntentId: string }>;

function unresolvedIntent(intent: RunParkIntent) {
  return intent.status === "parked" || intent.status === "attempting";
}

export function runNotificationPark(run: { lifecycle: RunLifecycle } | undefined, intents: readonly RunParkIntent[]): NotificationPark | undefined {
  if (run === undefined) return undefined;
  const { lifecycle } = run;
  if (lifecycle.state === "parked-gate") return { trigger: "gate-waiting", id: lifecycle.gateId };
  if (lifecycle.state === "parked-write") return { trigger: "write-parked", id: lifecycle.writeIntentId };
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "cancelled") return undefined;
  const unresolved = intents.filter(unresolvedIntent);
  const intent = unresolved.length === 1 ? unresolved[0] : undefined;
  return intent === undefined ? undefined : { trigger: "write-parked", id: intent.writeIntentId };
}
