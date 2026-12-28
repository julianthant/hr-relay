import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Toast as ToastPrimitive, type ToastObject } from "@base-ui/react/toast";
import {
  ToastIcon as BaseToastIcon, Toast as BaseToast, ToastContent as BaseToastContent,
  ToastTitle as BaseToastTitle, ToastViewport as BaseToastViewport,
} from "./base-toast.js";
import { cn } from "../../lib/class-names.js";
import { useAnyOverlayOpen, useDsModalOpen } from "./overlay-model.js";
import { Tooltip } from "./primitives-core.js";
import { ToastContext, toastLine, type DsToast, type ToastContextValue } from "./toast-model.js";

const TOAST_LIMIT = 3;
type NamedToast = Pick<DsToast, "name" | "sticky" | "hideDuringModal">;

export function ToastProvider({ children, hold = false }: { children: ReactNode; hold?: boolean }) {
  const modal = useDsModalOpen();
  return <ToastPrimitive.Provider limit={TOAST_LIMIT}><ToastActions hold={hold}>{children}</ToastActions><ToastViewport modal={modal} /></ToastPrimitive.Provider>;
}

function ToastActions({ children, hold }: { children: ReactNode; hold: boolean }) {
  const { add, close } = ToastPrimitive.useToastManager<NamedToast>();
  const nextId = useRef(0);
  const byKey = useRef(new Map<string, string>());
  const value = useMemo<ToastContextValue>(() => ({
    toast: input => {
      const id = `toast-${++nextId.current}`;
      const key = input.key ?? input.title;
      const earlier = byKey.current.get(key);
      if (earlier !== undefined) close(earlier);
      byKey.current.set(key, id);
      add({ id, title: input.title, data: { name: input.name, sticky: input.sticky, hideDuringModal: input.hideDuringModal },
        type: input.tone === "danger" ? "error" : input.tone,
        timeout: input.sticky || hold ? 0 : input.duration ?? (input.tone === "danger" ? 12000 : 3000),
      });
      return id;
    },
    dismiss: close,
  }), [add, close, hold]);
  return <ToastContext.Provider value={value}>{children}</ToastContext.Provider>;
}

export function Notice({ tone, title, name, sticky = false, hideDuringModal }: NamedToast & Pick<DsToast, "tone" | "title" | "description">) {
  const toasts = useContext(ToastContext);
  useEffect(() => {
    if (toasts === null) return;
    const id = toasts.toast({ tone, title, name, sticky, hideDuringModal, duration: 6000 });
    return () => toasts.dismiss(id);
  }, [toasts, tone, title, name, sticky, hideDuringModal]);
  if (toasts !== null) return null;
  return <div role={tone === "danger" ? "alert" : "status"}>{title}</div>;
}

function ToastName({ name }: { name: string }) {
  const [kept, setKept] = useState(name.length);
  const cut = useCallback((node: HTMLSpanElement | null) => {
    const text = node?.firstChild;
    if (!node || !text || node.scrollWidth <= node.clientWidth) return;
    const room = node.clientWidth - Number.parseFloat(getComputedStyle(node).fontSize), range = document.createRange();
    range.selectNodeContents(node);
    let end = name.length;
    while (end > 1 && range.getBoundingClientRect().width > room) range.setEnd(text, --end);
    setKept(end);
  }, [name]);
  return <span ref={cut} data-truncated={kept < name.length || undefined} className="min-w-0 overflow-hidden text-ellipsis">
    {kept < name.length ? `${name.slice(0, kept).trimEnd()}…` : name}
  </span>;
}

function ToastSentence({ title, name }: Pick<DsToast, "title" | "name">) {
  const line = toastLine(title, name);
  if (line === undefined) return <BaseToastTitle className="truncate">{title}</BaseToastTitle>;
  return <BaseToastTitle aria-label={title} className="flex overflow-hidden whitespace-pre">
    <span className="shrink-0">{line.before}</span>
    <ToastName key={line.shrinks} name={line.shrinks} />
    <span className="shrink-0">{line.after}</span>
  </BaseToastTitle>;
}

function toastStack(toasts: ToastObject<NamedToast>[], modal: boolean) {
  const active = toasts.filter(item => item.transitionStatus !== "ending");
  const eligible = modal ? active.filter(item => !item.data?.hideDuringModal) : active;
  const shown = eligible.slice(0, TOAST_LIMIT);
  const pinned = eligible.find(item => item.data?.sticky === "pinned");
  if (pinned && !shown.includes(pinned)) shown[TOAST_LIMIT - 1] = pinned;
  return { active, shown };
}

function useToastSlot(item: ToastObject<NamedToast>, shown: ToastObject<NamedToast>[]) {
  const index = shown.indexOf(item);
  const offset = index > 0 ? shown.slice(0, index).reduce((sum, card) => sum + (card.height ?? 0), 0) : 0;
  const [slot, setSlot] = useState({ index, offset });
  if (item.transitionStatus !== "ending" && (slot.index !== index || slot.offset !== offset)) setSlot({ index, offset });
  return slot;
}

function restoreToastFocus(before: ToastObject<NamedToast>[], shown: ToastObject<NamedToast>[]) {
  if (!before.some(item => item.data?.sticky === "pinned")) return;
  const focused = before.findIndex(item => item.ref?.current === document.activeElement);
  if (focused < 0 || shown.some(item => item.ref?.current === document.activeElement)) return;
  const neighbor = before.slice(0, focused).findLast(item => shown.some(card => card.id === item.id));
  (neighbor ?? shown[0])?.ref?.current?.focus();
}

function useToastLayout(shown: ToastObject<NamedToast>[], expanded: boolean, inert: boolean) {
  const previous = useRef(shown);
  const stackBottom = shown.length === 0 ? 0 : 12 + (expanded
    ? shown.reduce((sum, item) => sum + (item.height ?? 0), 0) + 8 * (shown.length - 1)
    : (shown[0]?.height ?? 0) + 14 * (shown.length - 1));
  const [published, setPublished] = useState(stackBottom);
  useEffect(() => {
    if (stackBottom >= published) {
      setPublished(stackBottom);
      return;
    }
    const timer = window.setTimeout(() => setPublished(stackBottom), 300);
    return () => window.clearTimeout(timer);
  }, [stackBottom, published]);
  useLayoutEffect(() => {
    if (!inert) restoreToastFocus(previous.current, shown);
    previous.current = shown;
    const root = document.documentElement;
    root.style.setProperty("--toast-stack-bottom", `${String(Math.max(stackBottom, published))}px`);
    return () => { root.style.removeProperty("--toast-stack-bottom"); };
  }, [stackBottom, published, shown, inert]);
}

function ToastViewport({ modal }: { modal: boolean }) {
  const { toasts, close } = ToastPrimitive.useToastManager<NamedToast>();
  const inert = useAnyOverlayOpen();
  const viewportRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const viewport = viewportRef.current;
    if (viewport === null) return;
    const observer = new MutationObserver(() => setExpanded(viewport.hasAttribute("data-expanded")));
    observer.observe(viewport, { attributes: true, attributeFilter: ["data-expanded"] });
    return () => observer.disconnect();
  }, []);
  const { active, shown } = toastStack(toasts, modal);
  useToastLayout(shown, expanded, inert);
  return <BaseToastViewport ref={viewportRef} aria-label="Notifications" data-ds-toast-viewport="default" inert={inert || undefined}>
    {toasts.map(item => <ToastCard key={item.id} item={item} active={active} shown={shown} inert={inert} modal={modal} close={close} />)}
  </BaseToastViewport>;
}

function ToastCard({ item, active, shown, inert, modal, close }: {
  item: ToastObject<NamedToast>;
  active: ToastObject<NamedToast>[];
  shown: ToastObject<NamedToast>[];
  inert: boolean;
  modal: boolean;
  close: (id: string) => void;
}) {
  const { index, offset } = useToastSlot(item, shown);
  const limited = index < 0;
  const moved = !limited && active[index] !== item;
  const position: CSSProperties & Record<`--toast-${string}`, string | number> = { "--toast-index": index, "--toast-offset-y": `${offset}px` };
  const title = typeof item.title === "string" ? item.title : "";
  return <Tooltip content={title} whenCut variant="wrap">
    <BaseToast toast={limited === item.limited ? item : { ...item, limited }} role={item.type === "error" ? "alert" : "status"}
      style={moved ? position : undefined}
      data-ds-toast-state="full" tabIndex={0} aria-label="Dismiss notification"
      onClick={() => close(item.id)} onKeyDown={event => {
        if (event.key !== "Enter" && event.key !== "Escape" && event.key !== " ") return;
        event.preventDefault();
        close(item.id);
      }}
      className={cn(inert && "pointer-events-none", modal && item.data?.hideDuringModal && "invisible")}>
      <BaseToastContent style={moved && index === 0 ? { opacity: 1 } : undefined}><BaseToastIcon type={item.type} />
        <ToastSentence title={title} name={item.data?.name} />
      </BaseToastContent>
    </BaseToast>
  </Tooltip>;
}
