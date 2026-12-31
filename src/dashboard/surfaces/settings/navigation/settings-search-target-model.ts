import { createContext, useContext, useEffect, useRef, type RefObject } from "react";
import { FirstScreenRevealedContext } from "../../../app/startup/first-screen.js";
import { DUO_SECURITY_TARGET } from "../preflight/preflight-remedy-model.js";

export const SettingsSearchTargetContext = createContext<{ target?: string; visit: number }>({ visit: 0 });

type SettingsSearchArrival = Readonly<{
  target: string | undefined; visit: number; section: string | undefined; label?: string; hold?: boolean; duoReturnFocus?: RefObject<boolean>;
}>;

function focusArrival(row: HTMLElement, destination: HTMLElement, label: string | undefined, hold: boolean) {
  const group = row.closest<HTMLElement>(".ds-form-group");
  if (group !== null) {
    const bounds = row.getBoundingClientRect(), frame = group.getBoundingClientRect(), style = getComputedStyle(group);
    const border = parseFloat(style.borderLeftWidth), padding = parseFloat(style.paddingLeft);
    if (bounds.width >= frame.width - 2 * (border + padding) - 1) {
      row.style.setProperty("--settings-arrival-left", `${frame.left + border - bounds.left}px`);
      row.style.setProperty("--settings-arrival-right", `${bounds.right - frame.right + border}px`);
    }
  }
  const previousAttributes = ["tabindex", "role", "aria-label"].map(name => [name, row.getAttribute(name)] as const);
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  row.scrollIntoView({ block: "center", inline: "nearest", behavior: reducedMotion ? "instant" : "smooth" });
  row.setAttribute("tabindex", "-1");
  if (label !== undefined) { row.setAttribute("role", "group"); row.setAttribute("aria-label", label); }
  destination.focus({ preventScroll: true });
  row.classList.remove("settings-search-arrival");
  void row.offsetWidth;
  row.classList.add("settings-search-arrival");
  const clearCue = () => {
    row.classList.remove("settings-search-arrival");
    row.removeAttribute("data-held");
    row.style.removeProperty("--settings-arrival-left");
    row.style.removeProperty("--settings-arrival-right");
  };
  const events = hold ? ["input", "change", "pointerdown", "keydown"] : [];
  if (hold) row.setAttribute("data-held", "true");
  for (const type of events) row.addEventListener(type, clearCue, { once: true });
  const timer = hold ? undefined : setTimeout(clearCue, 1400);
  return () => {
    for (const type of events) row.removeEventListener(type, clearCue);
    clearTimeout(timer);
    clearCue();
    for (const [name, value] of previousAttributes) { if (value === null) row.removeAttribute(name); else row.setAttribute(name, value); }
  };
}

function claimDuoReturn(returned: RefObject<string | undefined>, arrival: string, duoReturnFocus: RefObject<boolean> | undefined): boolean {
  if (duoReturnFocus?.current) {
    duoReturnFocus.current = false;
    returned.current = arrival;
  }
  return returned.current === arrival;
}

function focusIsElsewhere(container: HTMLElement): boolean {
  const active = document.activeElement;
  return active !== document.body && active !== container.closest(".settings-takeover");
}

export function useSettingsSearchArrival(content: RefObject<HTMLDivElement | null>, { target, visit, section, label, hold = false, duoReturnFocus }: SettingsSearchArrival): void {
  const revealed = useContext(FirstScreenRevealedContext);
  const returned = useRef<string | undefined>(undefined);
  useEffect(() => {
    const container = content.current;
    if (!revealed || container === null || target === undefined) return undefined;
    const duoReturn = claimDuoReturn(returned, JSON.stringify([target, visit, section, label, hold]), duoReturnFocus);
    if (duoReturn && focusIsElsewhere(container)) return undefined;
    const focusControl = hold && !duoReturn && (target.startsWith("protected.") || target === DUO_SECURITY_TARGET);
    let destination: HTMLElement | undefined;
    let restore: (() => void) | undefined;
    let frame = 0;
    const stop = () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      document.removeEventListener("focusin", moved);
      document.removeEventListener("pointerdown", stop, true);
      document.removeEventListener("keydown", stop, true);
    };
    const moved = (event: FocusEvent) => { if (event.target !== destination) stop(); };
    const arrive = () => {
      const found = [...container.querySelectorAll<HTMLElement>("[data-settings-path]")].find(element => element.dataset.settingsPath === target);
      if (found === undefined || found.getClientRects().length === 0) return;
      const next = focusControl ? found.querySelector<HTMLElement>("button:enabled, input:enabled") ?? found : found;
      if (next === destination) return;
      restore?.();
      destination = next;
      restore = focusArrival(found, next, label, hold);
    };
    const schedule = () => {
      if (!focusControl && destination?.isConnected) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(arrive);
    };
    const observer = new MutationObserver(schedule);
    document.addEventListener("focusin", moved);
    document.addEventListener("pointerdown", stop, true);
    document.addEventListener("keydown", stop, true);
    observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-state", "hidden", "style", "disabled"] });
    schedule();
    return () => {
      stop();
      restore?.();
    };
  }, [content, target, visit, section, label, hold, revealed, duoReturnFocus]);
}
