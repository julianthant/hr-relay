import { createContext } from "react";
import type { QueueSurfaceWire } from "../../models/dashboard/projection.js";

export const OperatorLabelContext = createContext("the operator");

export function startedByText(startedBy: QueueSurfaceWire["startedBy"], operator: string): string | undefined {
  if (startedBy === undefined) return undefined;
  return `Started by the assistant for ${operator}${startedBy.readOnly ? " · read only" : ""}`;
}
