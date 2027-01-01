import { useDashboardCommandBinding, useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { useContext, useEffect, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { cn } from "../../../lib/class-names.js";
import { FooterActionButton, type Flip, type Pressed } from "./footer-action-button.js";
import { isToggle, QueueDateCheckContext } from "./action-toggle-model.js";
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
}: {
  actions: readonly ActionDescriptorWire[];
  target: ActionTarget;
  onAction?: DashboardActionHandler;
}) {
  const footer = actionsAt(actions, "footer");
  const [pressed, setPressed] = useState<Pressed>(null);
  useEffect(() => {
    if (pressed === null) return undefined;
    const timer = setTimeout(() => setPressed(null), PENDING_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [pressed]);
  const [flip, setFlip] = useState<Flip>(null);
  const checking = useContext(QueueDateCheckContext);
  const scope = useDashboardCommandBinding()?.scope;
  const reason = useDashboardReadOnlyReason() ?? scope?.readOnlyReason;
  const servedToggle = footer.find(isToggle);
  const current = !checking && reason === undefined && flip !== null && flip.press.scope === scope && flip.press.runId === target.runId ? flip : null;
  const flipHolds = current !== null && servedToggle !== undefined && current.command === servedToggle.command
    && current.press.version === target.expectedVersion && servedToggle.expectedVersion === target.expectedVersion;
  useEffect(() => {
    if (flip === null || flipHolds || (current !== null && !current.confirmed)) return;
    setFlip(null);
    if (current?.queued && servedToggle !== undefined && servedToggle.command !== current.command
      && servedToggle.expectedVersion === target.expectedVersion) {
      void onAction(servedToggle, target)?.catch((cause: unknown) => window.reportError(cause));
    }
  }, [flip, current, flipHolds, servedToggle, target, onAction]);
  if (footer.length === 0) return null;
  return (
    <span className="flex items-center gap-[var(--ds-space-hair)]">
      {footer.map(action => <FooterActionButton key={action.key} action={action} target={target} onAction={onAction}
        flipped={isToggle(action) && flipHolds && action === servedToggle} flip={current} scope={scope} reason={reason}
        setFlip={setFlip} pressed={pressed} setPressed={setPressed} />)}
    </span>
  );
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

const GROUP_SCOPE = "Cancels the group";

function confirmDescription({ action, subject }: PendingCommand): string | undefined {
  const body = action.confirm?.body;
  if (action.command === "cancel") {
    const named = `Cancels ${subject}`;
    if (body?.startsWith(GROUP_SCOPE) === true) return `${named}${body.slice(GROUP_SCOPE.length)}`;
    const scope = action.key === "cancel-tree" ? `${named} and its people.` : `${named}.`;
    return body === undefined ? scope : `${scope} ${body}`;
  }
  if (body !== undefined || action.command !== "delete") return body;
  return action.label === "Delete group" ? `Removes ${subject}, its people and their logs from the queue.` : `Removes ${subject} and its logs from the queue.`;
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
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onCancel()}
      destructive={destructive}
      title={`${confirm.title.replace(/\?+$/, "")}?`}
      description={confirmDescription(pending)}
      confirmLabel={isDelete ? pending.action.label : confirm.confirmLabel}
      onConfirm={() => onConfirm(pending)}
      onCloseAutoFocus={event => restoreFocus(event, pending.triggerElement)}
    />
  );
}
