import type { RunRecord } from "../../../models/run/record.js";
import { assertRunStateFactOwner, type createRunStateFacts, type RunAdmissionFact, type RunStepFact } from "../../storage/sqlite/run-state-facts.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";

export interface StepPresentation {
  attempt: number;
  spanPath: string;
  name: string;
  startedAt?: string;
  endedAt?: string;
  outcome?: Extract<RunStepFact, { kind: "step-finished" }>["outcome"];
}

export function runStatePresentation(run: RunRecord, source: Pick<ReturnType<typeof createRunStateFacts>, "list">) {
  let admission: RunAdmissionFact | undefined;
  const steps: StepPresentation[] = [];
  const open = new Map<string, StepPresentation[]>();
  const rows = source.list(run.envelope.runId);
  for (const row of rows) {
    assertRunStateFactOwner(run, row);
    const { fact } = row;
    if (fact.kind === "admitted") {
      if (admission !== undefined) throw new Error("run-state-admission-ambiguous");
      admission = fact;
    } else if (fact.kind !== "claimed") {
      const key = `${fact.attempt}/${fact.execution}`;
      const pending = open.get(key) ?? [];
      if (fact.kind === "step-started") {
        const step = { attempt: fact.attempt, spanPath: fact.execution, name: fact.name, startedAt: fact.at };
        steps.push(step);
        pending.push(step);
        open.set(key, pending);
      } else {
        let step = pending.pop();
        if (step === undefined) {
          step = { attempt: fact.attempt, spanPath: fact.execution, name: nodeIdOfTaskSpanPath(fact.execution) ?? fact.execution };
          steps.push(step);
        }
        step.endedAt = fact.at;
        step.outcome = fact.outcome;
      }
    }
  }
  return { admission, steps, revision: rows.length };
}
