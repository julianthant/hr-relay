import type { Dispatch, MouseEvent, ReactNode, SetStateAction } from "react";
import { ArrowUpRight, ChevronsUp, ClipboardList, PauseCircle, Pause, Play, Pencil, RotateCcw, Search, Trash2, X } from "lucide-react";
import { IconActionButton } from "./icon-action-button.js";
import { dsIcon } from "../../../ds/theme/tokens.js";
import type { ActionDescriptorWire, ActionIconKey, ActionIntent } from "../../../../models/dashboard/actions.js";
import type { ActionTarget, DashboardActionHandler } from "./actions.js";
import { useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { isToggle } from "./action-toggle-model.js";

export type Pressed = { key: string; version: number } | null;
export type Flip = { press: Press; command: string; queued: boolean; confirmed: boolean } | null;
type Press = Readonly<{ key: string; runId: string; version: number }>;

const ICONS: Record<ActionIconKey, ReactNode> = {
  pause: <Pause aria-hidden className={dsIcon.md} />,
  resume: <Play aria-hidden className={dsIcon.md} />,
  archive: undefined,
  retry: <RotateCcw aria-hidden className={dsIcon.md} />,
  cancel: <X aria-hidden className={dsIcon.md} />,
  bump: <ChevronsUp aria-hidden className={dsIcon.md} />,
  delete: <Trash2 aria-hidden className={dsIcon.md} />,
  review: <ClipboardList aria-hidden className={dsIcon.md} />,
  resolve: <PauseCircle aria-hidden className={dsIcon.md} />,
  rename: <Pencil aria-hidden className={dsIcon.md} />,
  external: <ArrowUpRight aria-hidden className={dsIcon.md} />,
  drill: <Search aria-hidden className={dsIcon.md} />,
};

const INTENT_TONE: Record<ActionIntent, "destructive" | "warning" | "primary" | "muted"> = {
  primary: "primary",
  neutral: "muted",
  destructive: "destructive",
  violet: "muted",
  success: "primary",
  info: "primary",
  warning: "warning",
};

const unconfirmedCommand = (action: ActionDescriptorWire): boolean => action.kind === "command" && !action.confirm;

function shownAction(action: ActionDescriptorWire, isFlipped: boolean): { key: string; label: string; icon?: ActionIconKey } {
  if (!isFlipped) return { key: action.key, label: action.label, icon: action.icon };
  return isToggle(action) && action.command === "pause" ? { key: "resume", label: "Resume", icon: "resume" } : { key: "pause", label: "Pause", icon: "pause" };
}

type FooterButtonProps = Readonly<{
  action: ActionDescriptorWire; target: ActionTarget; onAction: DashboardActionHandler; flipped: boolean; flip: Flip;
  setFlip: Dispatch<SetStateAction<Flip>>; pressed: Pressed; setPressed: Dispatch<SetStateAction<Pressed>>;
}>;

function settleToggle(settled: ReturnType<DashboardActionHandler>, press: Press, setFlip: Dispatch<SetStateAction<Flip>>): void {
  const settle = (confirmed: unknown) => setFlip(now => now?.press !== press ? now
    : confirmed === true ? { ...now, confirmed: true } : null);
  if (settled === undefined) settle(false);
  else void settled.then(settle, (cause: unknown) => {
    window.reportError(cause);
    settle(false);
  });
}

function settlePending(settled: ReturnType<DashboardActionHandler>, press: Press, setPressed: Dispatch<SetStateAction<Pressed>>): void {
  if (settled === undefined) setPressed(null);
  else void settled.catch((cause: unknown) => { window.reportError(cause); })
    .finally(() => setPressed(now => now?.key === press.key && now.version === press.version ? null : now));
}

function holdsPress(action: ActionDescriptorWire, flipped: boolean, flip: Flip, target: ActionTarget): boolean {
  if (flipped) return true;
  return isToggle(action) && flip !== null && !flip.confirmed && flip.press.runId === target.runId && action.command !== flip.command;
}

function press(event: MouseEvent<HTMLButtonElement>, props: FooterButtonProps): void {
  const { action, target, onAction, setFlip, setPressed } = props;
  event.stopPropagation();
  if (holdsPress(action, props.flipped, props.flip, target)) {
    setFlip(now => now !== null && now.press === props.flip?.press ? { ...now, queued: true } : now);
    return;
  }
  const pressed = { key: action.key, runId: target.runId, version: target.expectedVersion };
  const toggle = isToggle(action);
  if (toggle || (unconfirmedCommand(action) && document.activeElement === event.currentTarget)) {
    event.currentTarget.closest("[data-demo-row-id]")?.querySelector<HTMLElement>("[data-queue-open], [data-queue-member-open]")?.focus({ preventScroll: true });
  }
  if (toggle) setFlip({ press: pressed, command: action.command, queued: false, confirmed: false });
  else if (unconfirmedCommand(action)) setPressed({ key: action.key, version: target.expectedVersion });
  const settled = onAction(action, target);
  if (toggle) settleToggle(settled, pressed, setFlip);
  else if (unconfirmedCommand(action)) settlePending(settled, pressed, setPressed);
}

export function FooterActionButton(props: FooterButtonProps) {
  const { action, target, flipped, pressed } = props;
  const shown = shownAction(action, flipped);
  const reason = useDashboardReadOnlyReason();
  const stale = isToggle(action) && action.expectedVersion !== target.expectedVersion;
  const disabled = stale || (action.kind === "command" && reason !== undefined);
  return <IconActionButton
    pending={pressed?.key === action.key && pressed.version === target.expectedVersion}
    tone={INTENT_TONE[action.intent]}
    icon={ICONS[shown.icon ?? "external"]}
    label={shown.label}
    title={disabled ? reason ?? "The action is out of date." : shown.label}
    disabled={disabled}
    onClick={event => press(event, props)}
  />;
}
