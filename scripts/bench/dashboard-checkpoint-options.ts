import { z } from "zod";
import { SEEDED_OPTIONS, seededProfile, seededSizeFromOptions, type SeededStoreSize } from "./seeded-store-options.js";

export const CHECKPOINT_OPTIONS = {
  runs: { type: "string", default: "5" }, warm: { type: "string", default: "3" }, output: { type: "string" }, tsx: { type: "boolean" },
  help: { type: "boolean" }, base: { type: "string" }, head: { type: "string" }, ...SEEDED_OPTIONS,
} as const;

type CheckpointValues = Readonly<{ runs?: string | undefined; warm?: string | undefined; base?: string | undefined; head?: string | undefined;
  seeded?: boolean | undefined; "seed-runs"?: string | undefined; "seed-paused"?: string | undefined; "seed-timeline"?: string | undefined;
  "seed-notifications"?: string | undefined; "seed-mix"?: string | undefined; "seeded-workspace"?: string | undefined }>;

export type CheckpointMode =
  | Readonly<{ kind: "copy"; profile: "development" | "staging" }>
  | Readonly<{ kind: "seeded"; size: SeededStoreSize }>
  | Readonly<{ kind: "compare"; size: SeededStoreSize; base: string; head: string }>;

const SEED_ONLY_OPTIONS = ["seed-runs", "seed-paused", "seed-timeline", "seed-notifications", "seed-mix", "seeded-workspace"] as const;
const ShaSchema = z.string().regex(/^[0-9a-f]{40}$/u, "checkpoint-compare-sha-invalid");

export function checkpointMode(positionals: readonly string[], values: CheckpointValues): CheckpointMode {
  const comparing = values.base !== undefined || values.head !== undefined;
  if (values.seeded !== true) {
    if (comparing) throw new Error("checkpoint-compare-seeded-required");
    if (SEED_ONLY_OPTIONS.some(option => values[option] !== undefined)) throw new Error("checkpoint-seed-option-requires-seeded");
    const [profile] = z.tuple([z.enum(["development", "staging"])]).parse(positionals);
    return { kind: "copy", profile };
  }
  if (values["seeded-workspace"] !== undefined) throw new Error("checkpoint-seeded-workspace-refused");
  seededProfile(positionals, values);
  const size = seededSizeFromOptions(values);
  if (!comparing) return { kind: "seeded", size };
  if (values.base === undefined || values.head === undefined) throw new Error("checkpoint-compare-sha-required");
  const base = ShaSchema.parse(values.base), head = ShaSchema.parse(values.head);
  if (base === head) throw new Error("checkpoint-compare-same-sha");
  return { kind: "compare", size, base, head };
}

export function checkpointCounts(values: CheckpointValues): Readonly<{ runs: number; warmReads: number }> {
  return { runs: z.coerce.number().int().min(1).max(20).parse(values.runs), warmReads: z.coerce.number().int().min(1).max(10).parse(values.warm) };
}

export function checkpointDataMode(mode: CheckpointMode): string {
  if (mode.kind === "copy") return `${mode.profile} clone`;
  return `seeded store, ${String(mode.size.runs)} runs, ${String(mode.size.pausedRuns)} paused, ${mode.size.mix} mix`;
}
