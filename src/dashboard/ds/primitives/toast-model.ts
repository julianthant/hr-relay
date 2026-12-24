import { createContext, useContext } from "react";

type DsToastTone = "info" | "success" | "warning" | "danger";

export interface DsToast {
  id: string;
  tone: DsToastTone;
  title: string;
  name?: string;
  duration?: number;
  sticky?: boolean;
  key?: string;
}

export interface ToastContextValue {
  toast: (toast: Omit<DsToast, "id">) => string;
  dismiss: (id: string) => void;
}

export const ToastContext = createContext<ToastContextValue | null>(null);

export function useToasts(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToasts() must be used inside <ToastProvider>");
  return ctx;
}

export const TOAST_SENTENCE_MAX = 45;

export function toastSentence(text: string, fallback: string): string {
  const sentence = text.replace(/(?<=[.!?])\s.*$/su, "").replace(/\.$/u, "");
  return sentence.length <= TOAST_SENTENCE_MAX ? sentence : fallback;
}

const NAME_END = 10;

export function toastLine(title: string, name: string | undefined): { before: string; shrinks: string; after: string } | undefined {
  const at = name === undefined ? -1 : title.indexOf(name);
  if (name === undefined || at < 0 || name.length <= NAME_END) return undefined;
  const end = at + name.length - NAME_END;
  return { before: title.slice(0, at), shrinks: title.slice(at, end), after: title.slice(end) };
}
