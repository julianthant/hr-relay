import type { ReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import { ApplicationAdmissionRefusedError } from "../../../storage/sqlite/run-store-contracts.js";
import { LifecycleFactsSchema } from "../../lifecycle/application-lifecycle-facts.js";

export async function readLifecycleView(model: ReadModel, seq: number, signal: AbortSignal) {
  const owner = new AbortController();
  try {
    await model.whenAt(seq, signal);
    for (;;) {
      const body = model.body("lifecycle");
      const position = model.position();
      if (body !== undefined && position.state === "live" && body.generation === position.generation && position.seq >= seq) {
        const facts = LifecycleFactsSchema.parse(JSON.parse(body.body));
        if (facts.runtimeGeneration === null) throw new ApplicationAdmissionRefusedError("application-runtime-unavailable");
        return { seq: position.seq, generation: position.generation, facts: { ...facts, runtimeGeneration: facts.runtimeGeneration } };
      }
      await model.open("lifecycle", AbortSignal.any([owner.signal, signal]));
      await model.whenAt(seq, signal);
    }
  } finally { owner.abort(); }
}
