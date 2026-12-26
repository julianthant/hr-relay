import { createContext, useEffect, useMemo, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { DashboardClient } from "../../client/index.js";
import { DashboardClientError } from "../../client/errors.js";
import { STARTUP_READ_DEADLINE_MS } from "../../state/use-bootstrap.js";

export const SLOW_STARTUP_MS = 5_000;
export { STARTUP_READ_DEADLINE_MS };
const FIRST_SCREEN_READS = new Set(["activityPopulation", "activityReport", "applicationLifecycle", "assistantActivity", "assistantConversation", "assistantHistory",
  "assistantModelPreference", "assistantModels", "calendar", "chatGptAccount", "checkChatGptAccount", "editableSettings", "intakeSession", "itemAttemptHistory",
  "notificationSnapshot", "preflightScopes", "readActivityPopulation", "readPreflight", "readProfileDuoKeys", "readiness", "runDetail", "runSection",
  "workbookCatalog", "workbookCompatibility", "workbookList", "workbookTypes", "workflowExplorer"]);
const STILL_LOADING = '[data-slot="skeleton"], [data-loading-layout], [aria-busy="true"]:not(button)';

export const FirstScreenRevealedContext = createContext(true);

export function useFirstScreen(screen: RefObject<HTMLElement | null>, mounted: boolean, client: DashboardClient, startDeadline?: () => StartupDeadline) {
  const [revealed, setRevealed] = useState(false);
  const [slow, setSlow] = useState(false);
  const deadline = useMemo(() => startDeadline?.() ?? startupDeadlineClient(client), [startDeadline, client]);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_STARTUP_MS);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    const node = screen.current;
    if (!mounted || node === null) { setRevealed(false); return; }
    if (revealed) { deadline.end(); return; }
    const complete = () => [...node.querySelectorAll(STILL_LOADING)].every(part => part.closest("[hidden]") !== null);
    const observer = new MutationObserver(() => { if (complete()) flushSync(() => setRevealed(true)); });
    observer.observe(node, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-busy", "data-slot", "data-loading-layout", "hidden"] });
    if (complete()) setRevealed(true);
    const timer = setTimeout(deadline.expire, STARTUP_READ_DEADLINE_MS);
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, [screen, mounted, revealed, deadline]);
  return { revealed: mounted && revealed, slow, client: deadline.client };
}

export type StartupDeadline = ReturnType<typeof startupDeadlineClient>;

export function startupDeadlineClient(client: DashboardClient, previous?: { readonly reads: Set<() => void> }) {
  let open = true;
  const expiries = new Set<() => void>();
  const reads = previous?.reads ?? new Set<() => void>();
  const failure = () => new DashboardClientError({ kind: "network", code: "DASHBOARD_READ_FAILED", message: ERROR_CATALOG.DASHBOARD_READ_FAILED.text, retryable: true });
  const wrap = (key: PropertyKey, value: unknown): unknown => {
    if (typeof value !== "function") return value;
    const call = value as (...args: unknown[]) => unknown;
    if (key !== "subscribeDay" && !FIRST_SCREEN_READS.has(String(key))) return (...args: unknown[]) => call.apply(client, args);
    return key === "subscribeDay" ? (input: Parameters<DashboardClient["subscribeDay"]>[0]) => {
      if (!open) return call.call(client, input);
      let settled = false;
      const settle = () => { settled = true; expiries.delete(expire); };
      const subscription = call.call(client, { ...input,
        onDay: (day: Parameters<typeof input.onDay>[0], cursor: Parameters<typeof input.onDay>[1]) => { settle(); input.onDay(day, cursor); },
        onState: (state: Parameters<typeof input.onState>[0]) => { if (state.state === "stopped") settle(); input.onState(state); } }) as ReturnType<DashboardClient["subscribeDay"]>;
      function expire() { subscription.close(); input.onState({ state: "stopped", error: failure() }); }
      if (!settled) expiries.add(expire);
      return subscription;
    } : (...args: unknown[]) => {
      const result = call.apply(client, args);
      if (!(result instanceof Promise)) return result;
      return new Promise((resolve, reject) => {
        const expire = () => reject(failure());
        reads.add(expire);
        result.then(value => { reads.delete(expire); resolve(value); }, (error: unknown) => {
          reads.delete(expire);
          reject(error instanceof Error ? error : failure());
        });
      });
    };
  };
  const wrappers = new Map<PropertyKey, unknown>();
  const proxy = new Proxy({}, {
    get: (_, key) => { if (!wrappers.has(key)) wrappers.set(key, wrap(key, Reflect.get(client, key))); return wrappers.get(key); },
    has: (_, key) => Reflect.has(client, key),
  });
  return {
    client: proxy as DashboardClient,
    reads,
    expire: () => { if (!open) return; open = false; for (const expire of [...expiries, ...reads]) expire(); expiries.clear(); reads.clear(); },
    end: () => { open = false; expiries.clear(); },
    pending: () => open,
  };
}
