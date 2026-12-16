import type { ComponentType, SVGProps } from "react";
import { cn } from "../../../lib/class-names.js";
import { type DsStatus } from "../../../ds/ui.js";
import { DS_STATUS, dsStatusAccessibleName, dsStatusText } from "../../../ds/primitives/status-model.js";
import {
  queueDisplayOf,
} from "../../../../models/dashboard/status-vocabulary.js";
import type { z } from "zod";
import type { QueueStatusSchema, StepInterruptWire } from "../../../../models/dashboard/projection.js";
import type { OutcomeWireSchema } from "../../../../models/dashboard/run-detail.js";

export type QueueStatus = z.infer<typeof QueueStatusSchema>;

export const NEEDS_YOU_STATUSES: readonly QueueStatus[] = ["awaiting-approval", "blocked", "failed", "interrupted"];

export type OutcomeWire = z.infer<typeof OutcomeWireSchema>;

export type TerminalOutcomeResult = Extract<OutcomeWire, { state: "terminal" }>["result"];

export type ProposedStatus = ReturnType<typeof queueDisplayOf>;

export interface ProposedStatusSpec {
  label: string;
  accessibleLabel: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  soloTone: string;
  iconClass: string;
  meaning: string;
}

export const PROPOSED_STATUS: Record<ProposedStatus, ProposedStatusSpec> = Object.fromEntries(
  (Object.keys(DS_STATUS) as ProposedStatus[]).map((status) => {
    const spec = DS_STATUS[status];
    return [
      status,
      {
        label: spec.label,
        accessibleLabel: dsStatusAccessibleName(status),
        icon: spec.icon,
        soloTone: spec.soloTone,
        iconClass: cn(spec.soloTone, spec.spin && "animate-spin motion-reduce:animate-none"),
        meaning: spec.meaning,
      },
    ];
  }),
) as Record<ProposedStatus, ProposedStatusSpec>;

export function dsStatusOf(status: QueueStatus): DsStatus {
  return queueDisplayOf(status);
}

export function statusText(status: ProposedStatus, age?: string): string {
  return dsStatusText(status, age);
}

export function statusAccessibleName(status: ProposedStatus, age?: string): string {
  return dsStatusAccessibleName(status, age);
}

export function stepInterruptLabel(interrupt: StepInterruptWire | undefined): string | undefined {
  if (interrupt?.step === "finish-write") return "Finishing the save first";
  if (interrupt?.action === "pause") return "This step will restart";
  if (interrupt?.action === "stop") return "This step is cancelled";
  return undefined;
}

export const QUIT_EFFECT = "A save in progress finishes first. Other steps restart on Resume.";

export type { QueueBusinessOutcome } from "../../../../models/dashboard/projection.js";
