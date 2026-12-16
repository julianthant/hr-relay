import { identityCeremonyFor, identityDraftProblem, optionFor, type IdentityGateAnswer } from "../../surfaces/run-detail/identity/identity-ceremony.js";
import { ready, refused, type ComposeInput } from "./command-compose.js";
import type { ComposedCommand } from "./command-dispatch.js";

export function composeGateAnswer({ action, context, envelope }: ComposeInput): ComposedCommand {
  const { gate, gateId, gateAnswer } = context;
  if (gate === undefined) return refused("this run served no identity-gate section, so there is no review to answer");
  if (gate.state !== "available") return refused(`the identity-gate section is ${gate.state}: ${"reason" in gate ? gate.reason : gate.message}`);
  if (gateId === undefined) return refused("the run detail names no open gate to answer");
  const served = gate.value;
  const request = (payload: unknown) => ready({ ...envelope, family: "gate", type: "answer-identity-gate",
    target: { runId: served.runId, gateId, expectedVersion: action.expectedVersion }, payload });
  if (action.resolution === "rejected") return request({ decision: "rejected", gateRef: served.gateRef });
  if (action.resolution !== "approved") return refused(`the served gate action ${action.key} is not an approval`);
  const ceremony = identityCeremonyFor(served);
  if (ceremony.kind === "unsupported") return refused(ceremony.reason);
  const decided: IdentityGateAnswer | undefined = gateAnswer
    ?? (ceremony.kind === "confirm" ? { decision: "approved", optionRef: ceremony.option.ref } : undefined);
  if (decided === undefined) {
    return refused(`this gate's ceremony is "${served.approvalShape}" and no operator answer was supplied; `
      + "the identity-approval dialog owns that answer and nothing here may author it");
  }
  const problem = identityDraftProblem(ceremony, decided);
  if (problem !== undefined) return refused(problem);
  if (optionFor(served.options, decided.optionRef) === undefined) return refused("the picked candidate is not one this review served");
  return request({ decision: "approved", gateRef: served.gateRef, optionRef: decided.optionRef });
}
