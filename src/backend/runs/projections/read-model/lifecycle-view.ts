import { setImmediate as yieldTurn } from "node:timers/promises";
import { z } from "zod";
import { ApplicationLifecycleSchema, type ApplicationLifecycle } from "../../../../models/dashboard/application-lifecycle.js";
import type { ReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import { ApplicationAdmissionRefusedError } from "../../../storage/sqlite/run-store-contracts.js";
import { LifecycleFactsSchema } from "../../lifecycle/application-lifecycle-facts.js";

const EnvelopeSchema = LifecycleFactsSchema.extend({ runs: z.array(z.unknown()) });
const batchSize = 512;
type Registered = (workflow: string) => boolean;
type Runs = z.infer<typeof LifecycleFactsSchema>["runs"];

function projectBatch(batch: Runs, registered: Registered) {
  let quitUnavailable = false;
  const targets = batch.map(run => {
    const unavailable = !registered(run.workflow);
    if (unavailable && !run.parkedWrite) quitUnavailable = true;
    return { runId: run.runId, expectedVersion: run.expectedVersion,
      ...(run.pause === undefined ? {} : { pause: run.pause, resumeUnavailable: run.resumeUnavailable }),
      pauseUnavailable: unavailable || run.pauseRefused };
  });
  return { targets: ApplicationLifecycleSchema.shape.targets.parse(targets), quitUnavailable };
}

async function parseLifecycleFacts(body: string, current: () => boolean, registered?: Registered) {
  const { runs: raw, ...facts } = EnvelopeSchema.parse(JSON.parse(body));
  const runs: Runs = [];
  const targets: ApplicationLifecycle["targets"] = [];
  let quitUnavailable = false;
  for (let offset = 0; offset < raw.length; offset += batchSize) {
    if (offset > 0) {
      await yieldTurn();
      if (!current()) return undefined;
    }
    const batch = LifecycleFactsSchema.shape.runs.parse(raw.slice(offset, offset + batchSize));
    runs.push(...batch);
    if (registered !== undefined) {
      const projection = projectBatch(batch, registered);
      targets.push(...projection.targets);
      quitUnavailable ||= projection.quitUnavailable;
    }
  }
  if (facts.runtimeGeneration === null) throw new ApplicationAdmissionRefusedError("application-runtime-unavailable");
  return { ...facts, runtimeGeneration: facts.runtimeGeneration, runs, targets, quitUnavailable };
}

export async function readLifecycleView(model: ReadModel, seq: number, signal: AbortSignal, registered?: Registered) {
  const owner = new AbortController();
  try {
    for (;;) {
      await model.whenAt(seq, signal);
      const body = model.body("lifecycle");
      const position = model.position();
      if (body === undefined || position.state !== "live" || body.generation !== position.generation || position.seq < seq) {
        await model.open("lifecycle", AbortSignal.any([owner.signal, signal]));
        continue;
      }
      const current = () => {
        const latest = model.position();
        return !signal.aborted && latest.state === "live" && latest.generation === position.generation && latest.seq === position.seq;
      };
      const facts = await parseLifecycleFacts(body.body, current, registered);
      if (facts !== undefined && current()) return { seq: position.seq, generation: position.generation, facts };
    }
  } finally { owner.abort(); }
}
