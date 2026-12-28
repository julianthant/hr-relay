import { z } from "zod";
import { RuntimeProfileSchema } from "../config/define-runtime-isolation.js";

const SeedScenarioSchema = z.enum(["empty", "everyday", "needs-you", "signed-out"]);
export type SeedScenario = z.infer<typeof SeedScenarioSchema>;

export const DashboardEnvironmentSchema = z.union([
  z.strictObject({ kind: z.literal("installed"), profile: RuntimeProfileSchema }),
  z.strictObject({ kind: z.literal("installed"), profile: RuntimeProfileSchema.exclude(["production"]), scenario: SeedScenarioSchema }),
  z.strictObject({ kind: z.literal("installed"), profile: RuntimeProfileSchema.exclude(["production"]), scenario: SeedScenarioSchema, interactive: z.literal(true) }),
]);
export type DashboardEnvironment = z.infer<typeof DashboardEnvironmentSchema>;

export const DashboardBuildStampSchema = z.strictObject({
  branch: z.string().min(1).max(255).optional(),
  commit: z.string().regex(/^[0-9a-f]{7,40}$/u).optional(),
});
export type DashboardBuildStamp = z.infer<typeof DashboardBuildStampSchema>;

export const DASHBOARD_BUILD_STAMP_META = "relay-build-stamp";
const UNKNOWN_ENVIRONMENT_LABEL = "Unknown environment";

export function environmentLabel(environment: DashboardEnvironment, { branch, commit }: DashboardBuildStamp): string {
  if (branch === undefined || commit === undefined) return UNKNOWN_ENVIRONMENT_LABEL;
  if (!("scenario" in environment)) {
    return `${environment.profile === "production" ? "Production" : branch} · ${commit}`;
  }
  return `${branch} · ${commit} · Seeded · ${"interactive" in environment ? "Interactive" : environment.scenario}`;
}
