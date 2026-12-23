import type { RunDetailSectionResponse } from "../../../../models/dashboard/run-detail.js";

export type IdentityGatePayload =
  Extract<RunDetailSectionResponse, { section: "identity-gate" }>["payload"];

export type IdentityGateAvailable = Extract<IdentityGatePayload, { state: "available" }>;
export type IdentityGateDetail = IdentityGateAvailable["value"];

export type IdentityGateOption = IdentityGateDetail["options"][number];

export type IdentityCeremony =
  | { readonly kind: "confirm"; readonly option: IdentityGateOption }
  | { readonly kind: "choose"; readonly options: readonly IdentityGateOption[] }
  | { readonly kind: "unsupported"; readonly reason: string };

export type IdentityGateAnswer = { readonly decision: "approved"; readonly optionRef: string };

function unsupportedShape(_shape: never): IdentityCeremony {
  return {
    kind: "unsupported",
    reason: "This decision cannot be approved here. Update Relay, then try again.",
  };
}

export function identityCeremonyFor(gate: IdentityGateDetail): IdentityCeremony {
  switch (gate.approvalShape) {
    case "one-click": {
      const [only, ...rest] = gate.options;
      if (only === undefined || rest.length > 0) {
        return {
          kind: "unsupported",
          reason: `the server called this a one-click approval and served ${
            String(gate.options.length)} approvable candidates. One click names exactly one person; `
            + "this packet does not say which.",
        };
      }
      return { kind: "confirm", option: only };
    }
    case "choose-a-candidate": {
      if (gate.options.length < 2) {
        return {
          kind: "unsupported",
          reason: "the server asked for a candidate to be CHOSEN and served "
            + `${String(gate.options.length)} of them. A choice among one is not a choice, and `
            + "picking it anyway would answer a question the server said it had.",
        };
      }
      return { kind: "choose", options: gate.options };
    }
    default:
      return unsupportedShape(gate.approvalShape);
  }
}

export function identityDraftProblem(ceremony: IdentityCeremony, answer: IdentityGateAnswer): string | undefined {
  switch (ceremony.kind) {
    case "unsupported":
      return ceremony.reason;
    case "confirm":
      return undefined;
    case "choose":
      return optionFor(ceremony.options, answer.optionRef) === undefined
        ? "Pick which candidate the separation document means."
        : undefined;
  }
}

export function optionFor(
  options: readonly IdentityGateOption[],
  ref: string,
): IdentityGateOption | undefined {
  return options.find((option) => option.ref === ref);
}
