import { z } from "zod";

export const SeededStoreSizeSchema = z.strictObject({
  runs: z.int().min(1).max(20_000).default(913),
  pausedRuns: z.int().min(0).default(20),
  timelineEntries: z.int().min(2).default(14),
  notifications: z.int().min(0).default(100),
}).refine(size => size.pausedRuns <= size.runs, { message: "seeded-store-paused-exceeds-runs" });
export type SeededStoreSize = z.infer<typeof SeededStoreSizeSchema>;

export const SEEDED_OPTIONS = {
  seeded: { type: "boolean" }, "seed-runs": { type: "string" }, "seed-paused": { type: "string" },
  "seed-timeline": { type: "string" }, "seed-notifications": { type: "string" }, "seeded-workspace": { type: "string" },
} as const;
export type SeededValues = Readonly<{ g4?: boolean | undefined; "g4-backend"?: string | undefined; seeded?: boolean | undefined; "seed-runs"?: string | undefined; "seed-paused"?: string | undefined;
  "seed-timeline"?: string | undefined; "seed-notifications"?: string | undefined; "seeded-workspace"?: string | undefined }>;

export function seededSizeFromOptions(values: SeededValues): SeededStoreSize {
  const count = (value: string | undefined) => value === undefined ? undefined : z.coerce.number().int().parse(value);
  return SeededStoreSizeSchema.parse({ runs: count(values["seed-runs"]), pausedRuns: count(values["seed-paused"]),
    timelineEntries: count(values["seed-timeline"]), notifications: count(values["seed-notifications"]) });
}

export function seededProfile(positionals: readonly string[], values: SeededValues): "development" {
  if (values.seeded !== true) throw new Error("seeded-store-mode-required");
  if (values.g4 === true || values["g4-backend"] !== undefined) throw new Error("seeded-store-g2-only");
  if (positionals.length > 1 || positionals[0] !== undefined && positionals[0] !== "development") throw new Error("seeded-store-profile-refused");
  return "development";
}
