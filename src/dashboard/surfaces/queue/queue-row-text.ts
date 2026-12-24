import type { ProposedStatus } from "../shared/status/status-model.js";
import type { QueueSurfaceWire } from "./queue-model.js";

export const CARD_TEXT_LENGTH = 42;

export const STATE_TEXT = {
  running: "Running",
  cancelling: "Cancelling",
  interrupted: "Interrupted",
  cancelled: "Stopped by you",
} as const satisfies Partial<Record<ProposedStatus, string>>;

export const CANCELLED_TEXT: Record<Exclude<NonNullable<QueueSurfaceWire["cancelledBy"]>, "operator">, string> = {
  logout: "Cancelled at log out",
  "stale-queue": "Not started on its day",
  "sign-in-hold": "Not started, sign-in failed",
};

export const DUO_TEXT = "Waiting for your Duo approval";
export const RETRIES_TEXT = "Retried people still run";

export type CardText = Readonly<{ card: string; full: string }>;

export function said(full: string, short: string): CardText {
  const text = full.trim().replace(/\.$/u, "");
  return { card: text.length > CARD_TEXT_LENGTH || /[.!?]\s/u.test(text) ? short : text, full };
}

export function stated(text: string | undefined): readonly CardText[] {
  return text === undefined ? [] : [{ card: text, full: text }];
}

export type CardRollup = Readonly<{ done: string; rest: readonly string[] }>;
export type CardSentence = Readonly<{ lead: readonly string[]; rollup?: CardRollup; text: string; full: string }>;

export function cardSentence({ lead, line, full, rollup }: Readonly<{ lead: readonly (string | undefined)[]; line: string; full: string; rollup?: CardRollup }>): CardSentence {
  const before = lead.filter(part => part !== undefined).filter(part => part !== "");
  const parts = [...before, ...(rollup === undefined ? [] : [rollup.done, ...rollup.rest])];
  return { lead: before, ...(rollup === undefined ? {} : { rollup }), text: parts.join(" · "), full: parts.map(part => part === line ? full : part).join(" · ") };
}
