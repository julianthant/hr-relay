import { useEffect, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";

let openModalCount = 0;
let openLayerCount = 0;
let openModalLayerCount = 0;
const modalListeners = new Set<() => void>();

function subscribeModals(onChange: () => void): () => void {
  modalListeners.add(onChange);
  return () => {
    modalListeners.delete(onChange);
  };
}

type OverlayKind = "modal" | "layer" | "modal-layer";

function bumpCount(kind: OverlayKind, delta: number): void {
  if (kind === "modal") openModalCount += delta;
  else openLayerCount += delta;
  if (kind === "modal-layer") openModalLayerCount += delta;
  modalListeners.forEach((listener) => listener());
}

export function useRegisterModal(kind: OverlayKind = "modal"): void {
  useEffect(() => {
    bumpCount(kind, 1);
    return () => bumpCount(kind, -1);
  }, [kind]);
}

export function useDsModalOpen(): boolean {
  return useSyncExternalStore(
    subscribeModals,
    () => openModalCount > 0,
    () => false,
  );
}

export function useAnyOverlayOpen(): boolean {
  return useSyncExternalStore(
    subscribeModals,
    () => openModalCount + openLayerCount > 0,
    () => false,
  );
}

export function useBackgroundHidden(): boolean {
  return useSyncExternalStore(
    subscribeModals,
    () => openModalCount + openModalLayerCount > 0,
    () => false,
  );
}

export function useEntered(): boolean {
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return entered;
}

export function protectNestedPopupEscape(event: KeyboardEvent): void {
  const dialog = event.target instanceof Element ? event.target.closest('[role="dialog"]') : null;
  if (dialog?.querySelector('[data-slot="dropdown-menu-content"][data-open], [data-slot="dropdown-menu-sub-content"][data-open], [data-slot="select-content"][data-open]')) event.preventDefault();
}

function closeTooltips(): void {
  document.dispatchEvent(new CustomEvent("tooltip.open"));
}

export function closeOnAnyKey(label: HTMLDivElement | null): (() => void) | undefined {
  if (label === null) return undefined;
  window.addEventListener("keydown", closeTooltips, true);
  return () => window.removeEventListener("keydown", closeTooltips, true);
}

export function isCutOff(element: Element | null): boolean {
  if (element === null) return false;
  return [element, ...element.querySelectorAll("*")].some(part => part.hasAttribute("data-truncated") || part.clientWidth > 1
    && getComputedStyle(part).overflowX !== "visible"
    && (part.scrollWidth > part.clientWidth || part.scrollHeight > part.clientHeight + 1));
}

export function handleSearchMenuKey(event: ReactKeyboardEvent<HTMLElement>, search: HTMLInputElement | null, close: () => void): void {
  if (search === null) return;
  if (event.key === "Escape" && event.target === search) {
    event.preventDefault();
    event.stopPropagation();
    close();
    return;
  }
  if (event.key !== "ArrowUp" || event.target !== event.currentTarget.querySelector('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')) return;
  event.preventDefault();
  event.stopPropagation();
  search.focus();
}
