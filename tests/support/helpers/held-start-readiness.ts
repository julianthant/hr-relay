import type { PreflightAdmission } from "../../../src/rules/preflight/preflight-admission.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import { healthyDashboardPreflightReport } from "../fixtures/preflight-seams.js";

export function heldStartReadiness() {
  let held: Promise<void> | undefined;
  return {
    holdNext(): () => void {
      const next = Promise.withResolvers<void>();
      held = next.promise;
      return () => next.resolve();
    },
    create: (clock: Clock): PreflightAdmission => ({
      prepare: async () => {
        const waiting = held;
        held = undefined;
        await waiting;
        return healthyDashboardPreflightReport(clock);
      },
      assertReady: () => undefined,
      read: () => healthyDashboardPreflightReport(clock),
    }),
  };
}
