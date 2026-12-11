import { z } from "zod";
import { RunRecordSchema, type RunRecord } from "../../../../models/run/record.js";
import type { ReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import { yieldToTimersAndRequests } from "./startup-turn.js";

const StartupPageSchema = z.strictObject({ runs: z.array(RunRecordSchema), next: z.int().positive().nullable() });

async function readBaseline(model: ReadModel, signal: AbortSignal) {
  await model.whenAt(0, signal);
  const runs: RunRecord[] = [], first = model.position();
  let offset: number | null = 0;
  while (offset !== null) {
    const page = new AbortController();
    const key: `startup:${string}` = `startup:${String(offset)}`;
    try {
      await model.open(key, AbortSignal.any([page.signal, signal]));
      const body = model.body(key);
      if (body === undefined || body.generation !== first.generation || body.seq !== first.seq) return undefined;
      const result = StartupPageSchema.parse(JSON.parse(body.body));
      runs.push(...result.runs);
      offset = result.next;
    } finally { page.abort(); }
    await yieldToTimersAndRequests();
  }
  return { start: first.seq, runs };
}

interface ModelStartupProjection {
  rebuildFromAuthority(baseline: { readonly start: number; readonly runs: readonly RunRecord[] }): "rebuilt" | "stale" | "degraded";
}

export async function initializeDashboardReadModel(model: ReadModel, projection: ModelStartupProjection): Promise<void> {
  const signal = AbortSignal.timeout(120_000);
  while (!signal.aborted) {
    const baseline = await readBaseline(model, signal);
    if (baseline !== undefined && projection.rebuildFromAuthority(baseline) !== "stale") return;
  }
  throw new Error("dashboard-model-startup-baseline-unavailable");
}
