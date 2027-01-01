import { ready, refused, type ComposeInput } from "./command-compose.js";
import type { ComposedCommand } from "./command-dispatch.js";

export function composeGateAnswer({ action, context, envelope }: ComposeInput): ComposedCommand {
  const { gate, gateId } = context;
  if (gate === undefined) return refused("this run served no identity-gate section, so there is no review to answer");
  if (gate.state !== "available") return refused(`the identity-gate section is ${gate.state}: ${"reason" in gate ? gate.reason : gate.message}`);
  if (gateId === undefined) return refused("the run detail names no open gate to answer");
  const served = gate.value;
  const request = (payload: unknown) => ready({ ...envelope, family: "gate", type: "answer-identity-gate",
    target: { runId: served.runId, gateId, expectedVersion: action.expectedVersion }, payload });
  if (action.resolution === "rejected") return request({ decision: "rejected", gateRef: served.gateRef });
  if (action.resolution !== "approved") return refused(`the served gate action ${action.key} is not an approval`);
  const [person, ...others] = served.options;
  if (person === undefined || others.length > 0) return refused("this review does not name exactly one person to approve");
  return request({ decision: "approved", gateRef: served.gateRef, optionRef: person.ref });
}
