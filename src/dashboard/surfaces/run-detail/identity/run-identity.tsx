import { Info } from "lucide-react";
import { useState } from "react";
import type { z } from "zod";
import {
  BulletList,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  Field,
  IconButton,
  Input,
  MetaLine,
  Well,
} from "../../../ds/ui.js";
import { dsIcon } from "../../../ds/theme/tokens.js";
import type { ActionDescriptorWire } from "../../../../models/dashboard/actions.js";
import {
  isTerminalQueueStatus,
  type QueueSurfaceWireSchema,
} from "../../../../models/dashboard/projection.js";
import { renameDraftProblem } from "./rename-draft.js";
import type { ActionTarget } from "../../shared/actions/actions.js";
import { runTiming } from "../../shared/status/format.js";

export type QueueSurfaceWire = z.infer<typeof QueueSurfaceWireSchema>;

export interface PendingRename {
  action: Extract<ActionDescriptorWire, { kind: "command" }>;
  target: ActionTarget;
  surface: QueueSurfaceWire;
  nowIso: string;
  source?: "queue" | "run-detail" | undefined;
  commandId?: string | undefined;
  requestedAt?: string | undefined;
  triggerElement?: HTMLElement | null | undefined;
}

export function RenameRunDialog({
  pending,
  onCancel,
  onConfirm,
  restoreFocus,
}: {
  pending: PendingRename | null;
  onCancel: () => void;
  onConfirm: (pending: PendingRename, name: string) => void;
  restoreFocus: (event: Event, trigger: PendingRename["triggerElement"]) => void;
}) {
  return (
    <Dialog open={Boolean(pending)} onOpenChange={(open) => !open && onCancel()}>
      {pending && (
        <RenameDialogBody
          key={String(pending.surface.runId)}
          pending={pending}
          onCancel={onCancel}
          onConfirm={onConfirm}
          restoreFocus={restoreFocus}
        />
      )}
    </Dialog>
  );
}

function RenameDialogBody({
  pending,
  onCancel,
  onConfirm,
  restoreFocus,
}: {
  pending: PendingRename;
  onCancel: () => void;
  onConfirm: (pending: PendingRename, name: string) => void;
  restoreFocus: (event: Event, trigger: PendingRename["triggerElement"]) => void;
}) {
  const surface = pending.surface;
  const named = surface.displayName.state === "present";
  const [name, setName] = useState(named && surface.displayName.state === "present" ? surface.displayName.value : "");
  const [attempted, setAttempted] = useState(false);
  const [ruleOpen, setRuleOpen] = useState(false);

  const problem = renameDraftProblem(name);
  const timing = runTiming(surface, pending.nowIso, isTerminalQueueStatus);

  const submit = (): void => {
    setAttempted(true);
    if (problem !== undefined) return;
    onConfirm(pending, name.trim());
  };

  return (
    <DialogContent
      size="sm"
      title={named ? "Rename this run" : "Name this run"}
      onCloseAutoFocus={event => restoreFocus(event, pending.triggerElement)}
    >
      <DialogBody className="flex flex-col gap-[var(--ds-space-snug)]">
        <Field
          label={
            <span className="flex items-center gap-[var(--ds-space-tight)]">
              Name
              <IconButton
                size="xs"
                label="What a name does"
                aria-expanded={ruleOpen}
                onClick={() => setRuleOpen((open) => !open)}
                icon={<Info aria-hidden className={dsIcon.sm} />}
              />
            </span>
          }
          error={attempted ? problem ?? null : null}
        >
          <Input
            value={name}
            autoFocus
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit();
            }}
            placeholder={surface.title}
          />
        </Field>
        {ruleOpen && (
          <Well>
            <BulletList
              items={[
                "It appears on the queue row and in the Run Panel.",
                "The subject and history are unchanged.",
                "It is yours — nothing downstream reads it.",
              ]}
            />
          </Well>
        )}
      </DialogBody>

      <DialogFooter
        meta={
          <MetaLine
            tone="faint"
            items={[
              `subject ${surface.title}`,
              surface.traceId,
              surface.runNumber.state === "present" ? `#${String(surface.runNumber.value)}` : false,
              timing?.text ?? false,
            ]}
          />
        }
      >
        <Button variant="muted" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" disabled={problem !== undefined} title={problem} onClick={submit}>
          Save the name
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
