import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import type { QueueSurfaceWireSchema } from "../../../models/dashboard/projection.js";
import { dsStatusOf, statusAccessibleName, type ProposedStatus } from "../shared/status/status-model.js";
import { elapsedSecondsBetween } from "../shared/status/format.js";
import { formatDuration } from "../../lib/date-format.js";
import { useServedView } from "../../state/served-clock.js";

export type QueueSurfaceWire = z.infer<typeof QueueSurfaceWireSchema>;
export type OperationSurfaceWire = Extract<QueueSurfaceWire, { surfaceKind: "operation" }>;
export type LinkedRunWire = QueueSurfaceWire["linkedRuns"][number];

interface StartedTogether {
  readonly people: readonly QueueItemGroup[];
  readonly filtered: boolean;
}

export interface QueueItemGroup {
  readonly key: string;
  readonly attempts: readonly QueueSurfaceWire[];
  readonly representative: QueueSurfaceWire;
  readonly dayNumberByRunId: ReadonlyMap<string, number>;
  readonly startedTogether?: StartedTogether;
}

interface RowInfoFact {
  readonly label: string;
  readonly state: "absent" | "present";
  readonly text: string;
}

export function rowInfoFacts(surface: QueueSurfaceWire): readonly RowInfoFact[] {
  const facts: RowInfoFact[] = [];
  const absent = (label: string, text: string): void => {
    facts.push({ label, state: "absent", text });
  };
  if (surface.subtitle.state === "absent") absent("Subtitle", surface.subtitle.reason);
  if (surface.subtitle.state === "present" && surface.subtitle.value !== queueRowTitle(surface)) {
    facts.push({ label: "Subtitle", state: "present", text: surface.subtitle.value });
  }
  if (surface.liveMessage.state === "absent") absent("Live message", surface.liveMessage.reason);
  if (surface.runNumber.state === "absent") absent("Run number", surface.runNumber.reason);
  if (surface.runNumber.state === "present") {
    facts.push({ label: "Run number", state: "present", text: `#${String(surface.runNumber.value)} of this workflow` });
  }
  if (surface.surfaceKind === "operation" && surface.memberPreview.state === "absent") {
    absent("Members", surface.memberPreview.reason);
  }
  return facts;
}

export function isStarting(surface: Pick<QueueSurfaceWire, "status" | "liveMessage" | "surfaceKind" | "pauseControl">): boolean {
  return surface.surfaceKind !== "operation" && surface.pauseControl?.state !== "paused" && dsStatusOf(surface.status) === "queued" && surface.liveMessage.state === "present";
}

export const STARTING_LABEL = "Starting";

export const NEEDS_DUO_LABEL = "Needs Duo";
export function isNeedsDuo(surface: Pick<QueueSurfaceWire, "operatorWait">): boolean {
  return surface.operatorWait.state === "present";
}
export const NEEDS_DUO_MEANING = "Approve the Duo push on your phone.";

export function queueRowTitle(surface: QueueSurfaceWire): string {
  return surface.displayName.state === "present" ? surface.displayName.value : surface.title;
}

export function queueRenameDraft(surface: QueueSurfaceWire, draft: string): string | undefined {
  const trimmed = draft.trim();
  if (trimmed.length === 0) return surface.displayName.state === "present" ? "" : undefined;
  return trimmed === queueRowTitle(surface) ? undefined : trimmed;
}

export function queueRowTitleTooltip(surface: QueueSurfaceWire): string | undefined {
  return surface.displayName.state === "present"
    ? `Named by you — subject is ${surface.title}`
    : undefined;
}

export function queueGateAge(surface: QueueSurfaceWire, nowIso: string): string | undefined {
  return surface.gateOpenedAt.state === "present"
    ? formatDuration(elapsedSecondsBetween(surface.gateOpenedAt.value, nowIso))
    : undefined;
}

export function queuePauseLabel(surface: QueueSurfaceWire): "Paused" | "Pausing" | undefined {
  return surface.pauseControl?.state === "paused" ? "Paused" : surface.pauseControl?.state === "pause-pending" ? "Pausing" : undefined;
}

export function queueRowAccessibleName(surface: QueueSurfaceWire, nowIso: string, shown: ProposedStatus = dsStatusOf(surface.status), title = queueRowTitle(surface)): string {
  if (surface.needsSaveAnswer) return `${title} — unclear save`;
  const label = isNeedsDuo(surface) ? NEEDS_DUO_LABEL : isStarting(surface) ? STARTING_LABEL : queuePauseLabel(surface);
  const age = queueGateAge(surface, nowIso);
  const status = label ?? statusAccessibleName(shown);
  return `${title} — ${status.toLowerCase()}${age ? ` · ${age}` : ""}`;
}

export function useQueueRowName(surface: QueueSurfaceWire, nowIso: string, status?: ProposedStatus, title?: string): string {
  return useServedView(nowIso, now => queueRowAccessibleName(surface, now, status, title));
}

const ATTENTION_ANNOUNCE_MS = 900;

export function useAttentionAnnounce(status: ProposedStatus): boolean {
  const attention = status === "waiting" || status === "failed" || status === "interrupted";
  const previous = useRef<ProposedStatus | null>(null);
  const [announcing, setAnnouncing] = useState(false);

  useEffect(() => {
    const was = previous.current;
    previous.current = status;
    if (was === null || was === status) return;
    if (!attention) {
      setAnnouncing(false);
      return;
    }
    setAnnouncing(true);
    const timer = window.setTimeout(() => setAnnouncing(false), ATTENTION_ANNOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [attention, status]);

  return announcing;
}
