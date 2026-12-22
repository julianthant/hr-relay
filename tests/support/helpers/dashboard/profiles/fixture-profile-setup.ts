import { ProfileDuoKeysReadSchema, PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import type { CommandResult } from "../../../../../src/rules/commands/commands.js";
import type { FrontendBootstrapWire } from "../../../../../src/models/dashboard/bootstrap.js";
import type { DashboardDayWire } from "../../../../../src/models/dashboard/projection.js";
import type { StartPlanWire as StartPlanResponse } from "../../../../../src/models/dashboard/start-plan.js";
import type * as FixtureBootstrapTypes from "../../../fixtures/dashboard/fixture-bootstrap.js";
import type * as FixtureIdentityTypes from "../../../fixtures/dashboard/fixture-identity.js";
import type * as FixtureQueueTypes from "../../../fixtures/dashboard/fixture-queue.js";


const PROFILE_SCOPE = { profileId: "00000000-0000-4000-8000-000000000001", epoch: 1 };

export const FIXTURE_ACTIVE_PROFILE_STATE = PublicProfileStateSchema.parse({
  state: "active", ...PROFILE_SCOPE, duoState: "ready",
  account: { name: "Smoke Test", initials: "ST", timekeeper: "Smoke Test", timekeeperInitials: "ST" },
});
export const FIXTURE_DUO_KEYS = ProfileDuoKeysReadSchema.parse({ ...PROFILE_SCOPE, snapshot: { revision: 1,
  keys: [{ id: "a".repeat(64), shortId: "aB12cd34", name: "Smoke security key", addedAt: "2026-11-10T16:30:00.000Z" }] } });

export interface FixtureDashboardProfile {
  readonly bootstrap: FrontendBootstrapWire;
  readonly day: DashboardDayWire;
  readonly descriptorHash: string;
  readonly startPlan?: StartPlanResponse;
  readonly commandResult?: CommandResult;
}

export type FixtureBffOptions = Readonly<{
    profile?: FixtureDashboardProfile;
    preflightScenario?: "ready" | "warning";
    dayWire?: DashboardDayWire;
    diagnosticFixture?: "restricted-jpeg";
    runCaptureScenario?: "evidence";
    runHistory?: "ready" | "active" | "empty";
  }>;

export function createFixtureProfileSetup({ FIXTURE_BOOTSTRAP, FIXTURE_DESCRIPTOR_HASH, FIXTURE_DAY_WIRE }: {
  FIXTURE_BOOTSTRAP: typeof FixtureBootstrapTypes.FIXTURE_BOOTSTRAP;
  FIXTURE_DESCRIPTOR_HASH: typeof FixtureIdentityTypes.FIXTURE_DESCRIPTOR_HASH;
  FIXTURE_DAY_WIRE: typeof FixtureQueueTypes.FIXTURE_DAY_WIRE;
}) {
  const DEFAULT_DASHBOARD_PROFILE: FixtureDashboardProfile = Object.freeze({
    bootstrap: FIXTURE_BOOTSTRAP,
    day: FIXTURE_DAY_WIRE,
    descriptorHash: FIXTURE_DESCRIPTOR_HASH,
  });

  return { DEFAULT_DASHBOARD_PROFILE };
}
