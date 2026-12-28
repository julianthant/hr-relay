import type { NoticeNavigation } from "../../state/inbox-control.js";
import { inboxMessage, type InboxWiring } from "../../state/inbox-wiring-adapter.js";
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useToasts } from "../../ds/primitives/toast-model.js";
import { usePersonPreferences } from "../../lib/person-preferences.js";
import { listedItems, type NotificationItem, type NotificationsState } from "./notifications-view-model.js";
import type { PersonPreferences } from "../../../models/config/person-preferences.js";

type NotificationRailInput = Readonly<{
  served: InboxWiring;
  open?: boolean;
  setOpen: (open: boolean) => void;
  onAlert?: (item: NotificationItem, sound: boolean) => void;
  scope?: object;
  onOpenNotification: NoticeNavigation["navigate"];
}>;

export type NotificationRailModel = Readonly<{
  state: NotificationsState;
  unread: number | undefined;
  openError: NotificationOpenError | undefined;
  changeOpen: (next: boolean) => void;
  canAct: (id: string) => boolean;
  canClear: (id: string) => boolean;
  onReadAll: () => void;
  onClear: (...ids: readonly string[]) => void;
  onClearAll: (show: "all" | "unread") => void;
  onOpenItem: (item: NotificationItem) => void;
}>;
export function alertSwitch(item: NotificationItem, preferences: PersonPreferences["notifications"]): boolean {
  if (item.kind === "command" || item.read || item.quiet === true || item.event?.kind === "write-parked") return false;
  if (item.tone === "positive") return preferences.runFinished !== "never";
  if (item.tone === "warning") return preferences.needsYou;
  if (item.tone === "danger") return preferences.failures;
  return false;
}

const unreadCount = (state: NotificationsState) => state.state === "ready" || state.local !== undefined ? listedItems(state).filter(item => !item.read).length : undefined;

export type NotificationOpenError = Readonly<{ message: string; revision: number }>;
type OpenAttempt = Readonly<{ item: NotificationItem; scope: object | undefined; controller: AbortController }>;
type Pending = RefObject<OpenAttempt | undefined>;

function dispose(pending: Pending): void {
  const attempt = pending.current;
  pending.current = undefined;
  attempt?.controller.abort();
}

function disposeAfterUnmount(pending: Pending, mounted: RefObject<boolean>): void {
  if (!pending.current) return;
  queueMicrotask(() => {
    if (!mounted.current) dispose(pending);
  });
}

function visibleAttempt(served: InboxWiring, scope: object | undefined, attempt: OpenAttempt): boolean {
  if (attempt.scope !== scope) return false;
  const row = listedItems(served.state).find(item => item.id === attempt.item.id);
  if (row === undefined || row.gone || row.targetKey !== attempt.item.targetKey) return false;
  return row.targetKey !== undefined || JSON.stringify(row.destination) === JSON.stringify(attempt.item.destination);
}

function useNotificationIntent({ scope, setOpen, onOpenNotification, served }: NotificationRailInput,
  pending: Pending, mounted: RefObject<boolean>) {
  const [failure, setFailure] = useState<OpenAttempt & NotificationOpenError>();
  const refusalRevision = useRef(0);
  const changeOpen = (next: boolean): void => {
    dispose(pending);
    setFailure(undefined);
    setOpen(next);
  };
  const onOpenItem = (item: NotificationItem): void => {
    if ((pending.current?.item.id === item.id && pending.current.scope === scope) || !served.canAct(item.id)) return;
    dispose(pending);
    const intent = { item, scope, controller: new AbortController() };
    pending.current = intent;
    setFailure(undefined);
    const current = () => mounted.current && pending.current === intent;
    const ignored = () => { if (current()) dispose(pending); };
    served.open(item, {
      navigate: onOpenNotification, current, ignored, controller: intent.controller,
      opened: () => { if (current()) changeOpen(false); },
      refused: message => {
        if (!current()) return;
        ignored();
        const title = item.kind === "run" ? "Could not open this run" : "Could not open this notification";
        const reason = message === inboxMessage("NOTIFICATION_TARGET_UNAVAILABLE") ? title : `${title} · ${message.replace(/\.$/u, "")}`;
        setFailure({ ...intent, revision: ++refusalRevision.current, message: reason });
      },
    });
  };
  const openError = failure !== undefined && visibleAttempt(served, scope, failure) ? failure : undefined;
  return { changeOpen, onOpenItem, openError };
}

export function useNotificationRailModel(input: NotificationRailInput): NotificationRailModel {
  const { open = false, onAlert, served } = input;
  const { notifications: switches } = usePersonPreferences().value;
  const alert = useRef(onAlert); alert.current = onAlert;
  const live = useRef({ open, switches }); live.current = { open, switches };
  const pending = useRef<OpenAttempt | undefined>(undefined);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    const attempt = pending.current;
    if (attempt && (!served.canAct(attempt.item.id) || !visibleAttempt(served, input.scope, attempt))) dispose(pending);
    const unsubscribe = served.onPublication(({ item }) => {
      if (live.current.open || !alertSwitch(item, live.current.switches)) return;
      alert.current?.(item, live.current.switches.sound !== "none");
    });
    return () => {
      mounted.current = false;
      unsubscribe();
      disposeAfterUnmount(pending, mounted);
    };
  }, [served, input.scope]);
  const intent = useNotificationIntent(input, pending, mounted);
  return {
    state: served.state, unread: unreadCount(served.state),
    ...intent,
    canAct: id => served.canAct(id),
    canClear: id => served.canClear(id),
    onReadAll: () => { void served.readAll(); },
    onClear: (...ids) => { void served.clear(...ids); },
    onClearAll: show => { void served.clearAll(show); },
  };
}
function alertLine({ title, subject, event, workflow, kind }: NotificationItem): { title: string; name?: string } {
  const line = event?.kind === "verified-done" ? event.text : title.replace(/\.$/u, "");
  const name = subject || (kind === "run" ? workflow : "");
  return name ? { title: `${line}: ${name}`, name } : { title: line };
}
function playNotificationSound(): void {
  const Context = typeof AudioContext === "undefined" ? undefined : AudioContext;
  if (Context === undefined) return;
  const audio = new Context();
  const oscillator = audio.createOscillator(), gain = audio.createGain();
  oscillator.type = "sine";
  oscillator.frequency.setValueAtTime(880, audio.currentTime);
  oscillator.frequency.setValueAtTime(660, audio.currentTime + 0.12);
  gain.gain.setValueAtTime(0.08, audio.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.3);
  oscillator.connect(gain).connect(audio.destination);
  oscillator.onended = () => { void audio.close(); };
  oscillator.start();
  oscillator.stop(audio.currentTime + 0.3);
}
export function useNotificationAlert(play: () => void = playNotificationSound) {
  const { toast } = useToasts();
  return useCallback((item: NotificationItem, sound: boolean) => {
    const finished = item.tone === "positive";
    toast({ tone: finished ? "success" : item.tone === "danger" ? "danger" : item.tone === "warning" ? "warning" : "info", ...alertLine(item), ...(item.tone === "danger" ? { duration: 6000 } : {}) });
    if (sound) play();
  }, [toast, play]);
}
