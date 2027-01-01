import type { z } from "zod";
import type { RunTransitionRequestSchema } from "./run-store-contracts.js";

type RunTransitionRequest = z.input<typeof RunTransitionRequestSchema>;

const issued = new WeakSet<object>();

export function launchFailureTransition(request: RunTransitionRequest): RunTransitionRequest {
  issued.add(request);
  return request;
}

export function consumeLaunchFailure(request: unknown): boolean {
  return typeof request === "object" && request !== null && issued.delete(request);
}
