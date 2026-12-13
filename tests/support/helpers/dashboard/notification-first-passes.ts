import { onTestFinished } from "vitest";
import { StartupObservationSchema, startupObservations } from "../../../../src/backend/app/composition/dashboard/startup-observation.js";

export function notificationFirstPasses() {
  const waiters: ((outcome: string) => void)[] = [];
  const observe = (message: unknown) => {
    const { phase, outcome } = StartupObservationSchema.parse(message);
    if (phase === "notification-observer") for (const resolve of waiters.splice(0)) resolve(outcome);
  };
  startupObservations.subscribe(observe);
  onTestFinished(() => { startupObservations.unsubscribe(observe); });
  return () => new Promise<string>(resolve => { waiters.push(resolve); });
}
