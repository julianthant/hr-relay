import { useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { useEffect, useState } from "react";
import { ArrowUpRight, RotateCcw, Trash2 } from "lucide-react";
import { cn } from "../../../lib/class-names.js";
import { IconActionButton } from "./icon-action-button.js";
import { FooterActionButton, type Flip, type Pressed } from "./footer-action-button.js";
import { isToggle } from "./action-toggle-model.js";
import {
  commandResultTitle,
  type CommandResultFeedEntry,
  intentPill,
  outcomeAction,
} from "./actions-model.js";
import { BareButton, ConfirmDialog, FailureNotice, Notice, Tooltip } from "../../../ds/ui.js";
import { dsFocus, dsIcon, dsMotion, dsRadius } from "../../../ds/theme/tokens.js";
import {
  actionsAt,
  type ActionDescriptorWire,
} from "../../../../models/dashboard/actions.js";

export interface ActionTarget {
  runId: string;
  expectedVersion: number;
}

export type DashboardActionHandler = (action: ActionDescriptorWire, target: ActionTarget) => Promise<void | boolean> | void;

const NOOP_ACTION: DashboardActionHandler = () => {};

const PENDING_LIMIT_MS = 15_000;

export function CommandResultFeed({ results }: { results: readonly CommandResultFeedEntry[] }) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  return <>{results.filter(entry => !dismissed.has(entry.id)).map(entry => entry.settlement.reason === "conflict"
    ? <Notice key={entry.id} tone="warning" title={commandResultTitle(entry)} />
    : <FailureNotice key={entry.id} sentence={commandResultTitle(entry)} onDismiss={() => setDismissed(current => new Set(current).add(entry.id))} />)}</>;
}

export function FooterActions({
  actions,
  target,
  onAction = NOOP_ACTION,
  onPreviewAction,
}: {
  actions: readonly ActionDescriptorWire[];
  target: ActionTarget;
  onAction?: DashboardActionHandler;
  onPreviewAction?: (action: 'retry' | 'delete') => void;
}) {
  const footer = actionsAt(actions, "footer");
  const [pressed, setPressed] = useState<Pressed>(null);
  useEffect(() => {
    if (pressed === null) return undefined;
    const timer = setTimeout(() => setPressed(null), PENDING_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [pressed]);
  const [flip, setFlip] = useState<Flip>(null);
  const servedToggle = footer.find(isToggle);
  const flipHolds = flip !== null && servedToggle !== undefined && flip.runId === target.runId
    && flip.command === servedToggle.command && flip.version === target.expectedVersion;
  useEffect(() => {
    if (flip === null || flipHolds || !flip.confirmed) return;
    if (flip.runId === target.runId && flip.queued && servedToggle !== undefined && servedToggle.command !== flip.command) void onAction(servedToggle, target);
    setFlip(null);
  }, [flip, flipHolds, servedToggle, target, onAction]);
  if (footer.length === 0 && !onPreviewAction) return null;
  return (
    <span className="flex items-center gap-[var(--ds-space-hair)]">
      {onPreviewAction && footer.length === 0 && <PreviewActions onPreviewAction={onPreviewAction} />}
      {footer.map(action => <FooterActionButton key={action.key} action={action} target={target} onAction={onAction}
        flipped={isToggle(action) && flipHolds && action === servedToggle} flip={flip} setFlip={setFlip} pressed={pressed} setPressed={setPressed} />)}
    </span>
  );
}

function PreviewActions({ onPreviewAction }: { onPreviewAction: (action: 'retry' | 'delete') => void }) {
  return <>
    <IconActionButton tone="muted" icon={<RotateCcw aria-hidden className={dsIcon.sm} />} label="Retry" onClick={event => { event.stopPropagation(); onPreviewAction('retry'); }} />
    <IconActionButton tone="destructive" icon={<Trash2 aria-hidden className={dsIcon.sm} />} label="Delete" onClick={event => { event.stopPropagation(); onPreviewAction('delete'); }} />
  </>;
}

export function OutcomeActionButton({
  actions,
  target,
  onAction = NOOP_ACTION,
  className,
  omitKeys,
}: {
  actions: readonly ActionDescriptorWire[];
  target: ActionTarget;
  onAction?: DashboardActionHandler;
  className?: string;
  omitKeys?: readonly string[];
}) {
  const action = outcomeAction(actions);
  const reason = useDashboardReadOnlyReason();
  if (!action || omitKeys?.includes(action.key)) return null;

  if (action.key === "open-gate") {
    return (
      <Tooltip content={action.label}>
        <BareButton
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void onAction(action, target);
          }}
          aria-label={action.label}
          className={cn(
            "inline-flex shrink-0 cursor-pointer items-center justify-center border",
            "h-[var(--ds-h-xs)] w-[var(--ds-h-xs)]",
            "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)]",
            "text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]",
            dsRadius.sm,
            dsFocus,
            dsMotion.fast,
            className,
          )}
        >
          <ArrowUpRight aria-hidden className={dsIcon.sm} />
        </BareButton>
      </Tooltip>
    );
  }

  return (
    <BareButton
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        void onAction(action, target);
      }}
      disabled={action.kind === "command" && reason !== undefined}
      className={cn(intentPill(action.intent, "sm"), "font-sans", className)}
    >
      {action.label}
    </BareButton>
  );
}

export interface PendingCommand {
  action: Extract<ActionDescriptorWire, { kind: "command" }>;
  target: ActionTarget;
  subject: string;
  traceId: string;
  workflowLabel: string;
  source?: "queue" | "run-detail" | undefined;
  commandId?: string | undefined;
  requestedAt?: string | undefined;
  triggerElement?: HTMLElement | null | undefined;
}

export function ConfirmCommandDialog({
  pending,
  onCancel,
  onConfirm,
  restoreFocus,
}: {
  pending: PendingCommand | null;
  onCancel: () => void;
  onConfirm: (pending: PendingCommand) => void;
  restoreFocus: (event: Event, trigger: PendingCommand["triggerElement"]) => void;
}) {
  const confirm = pending?.action.confirm;
  if (pending === null || confirm === undefined) return null;
  const destructive = confirm.tone === "destructive";
  const isDelete = pending.action.command === "delete";
  const group = pending.action.label === "Delete group";
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onCancel()}
      destructive={destructive}
      title={`${confirm.title.replace(/\?+$/, "")}?`}
      description={confirm.body ?? (isDelete
        ? (group ? `Removes ${pending.subject}, its people and their logs from the queue.` : `Removes ${pending.subject} and its logs from the queue.`)
        : undefined)}
      confirmLabel={isDelete ? pending.action.label : confirm.confirmLabel}
      onConfirm={() => onConfirm(pending)}
      onCloseAutoFocus={event => restoreFocus(event, pending.triggerElement)}
    />
  );
}
