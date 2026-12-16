import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Toast as ToastPrimitive } from "@base-ui/react/toast";
import {
  ToastIcon as BaseToastIcon, Toast as BaseToast, ToastContent as BaseToastContent,
  ToastTitle as BaseToastTitle, ToastDescription as BaseToastDescription, ToastViewport as BaseToastViewport,
} from "./base-toast.js";
import { cn } from "../../lib/class-names.js";
import { useAnyOverlayOpen } from "./overlay-model.js";
import { ToastContext, type DsToast, type ToastContextValue } from "./toast-model.js";

export function ToastProvider({ children, hold = false }: { children: ReactNode; hold?: boolean }) {
  const manager = useMemo(() => ToastPrimitive.createToastManager(), []);
  const nextId = useRef(0);
  const byKey = useRef(new Map<string, string>());
  const value = useMemo<ToastContextValue>(() => ({
    toast: input => {
      const id = `toast-${++nextId.current}`;
      const key = input.key ?? input.title;
      const earlier = byKey.current.get(key);
      if (earlier !== undefined) manager.close(earlier);
      byKey.current.set(key, id);
      manager.add({ id, title: input.title, description: input.description,
        type: input.tone === "danger" ? "error" : input.tone,
        timeout: input.sticky || hold ? 0 : input.duration ?? (input.tone === "danger" ? 12000 : 3000),
      });
      return id;
    },
    dismiss: id => manager.close(id),
  }), [manager, hold]);
  return <ToastContext.Provider value={value}><ToastPrimitive.Provider toastManager={manager} limit={3}>
    {children}<ToastViewport />
  </ToastPrimitive.Provider></ToastContext.Provider>;
}

export function Notice({ tone, title, description, sticky = false }: Pick<DsToast, "tone" | "title" | "description" | "sticky">) {
  const toasts = useContext(ToastContext);
  useEffect(() => {
    if (toasts === null) return;
    const id = toasts.toast({ tone, title, description, sticky, duration: 6000 });
    return () => toasts.dismiss(id);
  }, [toasts, tone, title, description, sticky]);
  if (toasts !== null) return null;
  return <div role={tone === "danger" ? "alert" : "status"}><span>{title}</span><span>{description}</span></div>;
}

function ToastViewport() {
  const { toasts, close } = ToastPrimitive.useToastManager();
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
  const shown = toasts.filter(item => item.limited !== true);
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
    const root = document.documentElement;
    root.style.setProperty("--toast-stack-bottom", `${String(Math.max(stackBottom, published))}px`);
    return () => { root.style.removeProperty("--toast-stack-bottom"); };
  }, [stackBottom, published]);
  return <BaseToastViewport ref={viewportRef} aria-label="Notifications" data-ds-toast-viewport="default" inert={inert || undefined}>
    {toasts.map(item => {
      return <BaseToast key={item.id} toast={item} role={item.type === "error" ? "alert" : "status"} data-ds-toast-state="full" tabIndex={0} aria-label="Dismiss notification"
        onClick={() => close(item.id)} onKeyDown={event => { if (event.key === "Enter" || event.key === "Escape" || event.key === " ") close(item.id); }}
        className={cn(inert && "pointer-events-none")}>
        <BaseToastContent><BaseToastIcon type={item.type} />
          <div className="min-w-0 flex-1"><BaseToastTitle /><BaseToastDescription />
          </div>
        </BaseToastContent>
      </BaseToast>;
    })}
  </BaseToastViewport>;
}
