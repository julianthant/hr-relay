import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { StatusPill } from "../../../ds/ui.js";
import type { QueueSurfaceWire, StepInterruptWire } from "../../../../models/dashboard/projection.js";
import {
  stepInterruptLabel,
  type QueueBusinessOutcome,
  type OutcomeWire,
  type ProposedStatus,
  type QueueStatus,
  type TerminalOutcomeResult,
} from "./status-model.js";

export type { OutcomeWire, ProposedStatus, QueueStatus, TerminalOutcomeResult };

const RELAY_CANCELLATION = { logout: "RUN_LOGOUT_CANCELLED", "stale-queue": "RUN_STALE_QUEUE_CANCELLED", "sign-in-hold": "RUN_SIGN_IN_HOLD_CANCELLED" } as const;

type Pause = "paused" | "requested" | undefined;

function completedTone(status: ProposedStatus, outcome: QueueBusinessOutcome | undefined) {
  const completedOutcome = (status === "verifiedDone" || status === "doneWarnings") ? outcome : undefined;
  if (!completedOutcome) return { completedOutcome, tone: undefined };
  const key: ProposedStatus = completedOutcome.tone === "success" ? "verifiedDone" : completedOutcome.tone === "warning" ? "doneWarnings" : "cancelled";
  return { completedOutcome, tone: key };
}

function pauseState(pauseControl: QueueSurfaceWire["pauseControl"] | undefined): Pause {
  if (pauseControl?.state === "paused") return "paused";
  return pauseControl?.state === "pause-pending" ? "requested" : undefined;
}

function badgeMeaning(status: ProposedStatus, cancelledBy: QueueSurfaceWire["cancelledBy"] | undefined, pause: Pause, interrupt: StepInterruptWire | undefined): string | undefined {
  if (status === "cancelled" && cancelledBy !== undefined && cancelledBy !== "operator") return ERROR_CATALOG[RELAY_CANCELLATION[cancelledBy]].text;
  return pause === "paused" ? undefined : stepInterruptLabel(interrupt);
}

export function StatusBadge({
  status,
  label,
  age,
  outcome,
  pauseControl,
  cancelledBy,
  interrupt,
  meaning: servedMeaning,
}: {
  status: ProposedStatus;
  cancelledBy?: QueueSurfaceWire["cancelledBy"];
  pauseControl?: QueueSurfaceWire["pauseControl"];
  interrupt?: StepInterruptWire;
  meaning?: string;
  outcome?: QueueBusinessOutcome;
  label?: string;
  age?: string;
}) {
  const { completedOutcome, tone } = completedTone(status, outcome);
  const pause = pauseState(pauseControl);
  const meaning = servedMeaning ?? badgeMeaning(status, cancelledBy, pause, interrupt);
  return <StatusPill status={status} pause={pause} dot={tone} label={completedOutcome?.label ?? label} age={age} size="sm"
    {...(meaning === undefined ? {} : { meaning })} />;
}
