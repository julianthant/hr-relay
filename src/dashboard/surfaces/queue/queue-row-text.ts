import type { ProposedStatus } from "../shared/status/status-model.js";
import type { QueueSurfaceWire } from "./queue-model.js";

export const CARD_TEXT_LENGTH = 42;

export const STATE_TEXT: Record<ProposedStatus, string> = {
  waiting: "Waiting for your decision",
  failed: "Stopped on an error",
  parked: "Save not confirmed",
  running: "In progress",
  cancelling: "Cancelling",
  queued: "Waiting to start",
  interrupted: "Interrupted",
  cancelled: "Stopped by you",
  verifiedDone: "Done",
  doneWarnings: "Finished with warnings",
};

export const CANCELLED_TEXT: Record<Exclude<NonNullable<QueueSurfaceWire["cancelledBy"]>, "operator">, string> = {
  logout: "Cancelled at log out",
  "stale-queue": "Not started on its day",
  "sign-in-hold": "Not started, sign-in failed",
};

export const DUO_TEXT = "Waiting for your Duo approval";
export const RETRIES_TEXT = "Retried people still run";

export type CardText = Readonly<{ card: string; full: string }>;

export function said(full: string | undefined, short: string): CardText {
  const text = (full ?? short).trim().replace(/\.$/u, "");
  return { card: text.length > CARD_TEXT_LENGTH || /[.!?]\s/u.test(text) ? short : text, full: full ?? short };
}

export function stated(text: string | undefined): readonly CardText[] {
  return text === undefined ? [] : [{ card: text, full: text }];
}
