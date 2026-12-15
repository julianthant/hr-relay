import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";

export const profileFixtures = createProfileFixtureSet();

export async function openCorpus(migrationOwner: string, instant = "2026-08-28T16:00:00.000Z") {
  const profile = await profileFixtures.create();
  const path = profile.path;
  const clock = manualClock(new Date(instant));
  const database = AuthorityDatabase.open({ path, busyTimeoutMs: 1_000, migrationOwner }, { clock });
  return { profile, path, clock, database };
}

export function corruptRunSource(raw: DatabaseSync, sql: string, ...values: (string | number | null)[]) {
  const trigger = z.object({ sql: z.string() }).parse(raw.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='runs_identity'").get());
  raw.exec("DROP TRIGGER runs_identity");
  try { raw.prepare(sql).run(...values); }
  finally { raw.exec(trigger.sql); }
}

export const TEST_CURSOR_SIGNING_KEY = new Uint8Array(32).fill(0x53);
const MEASURED_SEARCH_DESCRIPTOR = Object.freeze({
  id: "separations",
  label: "Separations",
  code: "sp",
  category: "separation",
});

export function resolveMeasuredSearchDescriptor(workflowId: string) {
  return workflowId === MEASURED_SEARCH_DESCRIPTOR.id ? MEASURED_SEARCH_DESCRIPTOR : undefined;
}

const CursorAttackPayloadSchema = z.strictObject({
  version: z.literal(1),
  queryHash: z.string(),
  sourceIdentity: z.string(),
  authorityGeneration: z.number().int().nonnegative(),
  expiresAt: z.string(),
  generatedAt: z.string(),
  order: z.literal("match-strength/enqueued-desc/run-id-asc:v2"),
  after: z.strictObject({
    matchRank: z.number().int().nonnegative(),
    enqueuedAt: z.string(),
    runId: z.string(),
  }),
  served: z.strictObject({
    generation: z.number().int().nonnegative(),
    pages: z.number().int().positive(),
    digest: z.string(),
  }),
});

export function forgeCursorWithDisclosedSource(
  cursor: string,
  after: Readonly<{ enqueuedAt: string; runId: string }>,
): string {
  const [prefix, encoded] = cursor.split(".");
  if (prefix !== "sc1" || encoded === undefined) throw new Error("test cursor does not carry an sc1 payload");
  const payload = CursorAttackPayloadSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
  const forgedPayload = canonicalJsonStringify({ ...payload, after: { ...payload.after, ...after } });
  const forgedEncoded = Buffer.from(forgedPayload, "utf8").toString("base64url");
  const forgedDigest = createHash("sha256")
    .update("cross-date-search-cursor:v1\0")
    .update(payload.sourceIdentity)
    .update("\0")
    .update(forgedEncoded)
    .digest("hex");
  return `sc1.${forgedEncoded}.${forgedDigest}`;
}

export function queuedSearchCorpusCandidate(input: Readonly<{
  seed: number;
  shape?: "single" | "preview";
  dryRun?: boolean;
  resolvedInstance?: Readonly<Record<string, "prod">>;
}>): RunRecord {
  const base = runRecordOf({
    seed: input.seed,
    workflow: "separations",
    shape: input.shape ?? "single",
    dryRun: input.dryRun ?? true,
    enqueuedAt: "2026-08-28T15:00:00.000Z",
  });
  return RunRecordSchema.parse({
    ...base,
    envelope: {
      ...base.envelope,
      resolvedInstance: input.resolvedInstance ?? {
        kuali: "prod",
        "new-kronos": "prod",
        ucpath: "prod",
      },
    },
  });
}
