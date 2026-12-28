import { createContext, useEffect, useMemo, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { DashboardClient } from "../../client/index.js";
import { DashboardClientError } from "../../client/errors.js";
import { expiredOpeningReads } from "../../state/run-data-changes.js";
import { STARTUP_READ_DEADLINE_MS } from "../../state/use-bootstrap.js";

export const SLOW_STARTUP_MS = 5_000;
export { STARTUP_READ_DEADLINE_MS };
const ANALYTICS_READS = new Set(["activityPopulation", "activityReport", "readActivityPopulation"]);
const FIRST_SCREEN_READS = new Set([...ANALYTICS_READS, "applicationLifecycle", "assistantActivity", "assistantConversation", "assistantHistory",
  "assistantModelPreference", "assistantModels", "calendar", "chatGptAccount", "checkChatGptAccount", "editableSettings", "itemAttemptHistory",
  "notificationSnapshot", "preflightScopes", "readPreflight", "readProfileDuoKeys", "readiness", "runDetail", "runSection",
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

const failure = () => new DashboardClientError({ kind: "network", code: "DASHBOARD_READ_FAILED", message: ERROR_CATALOG.DASHBOARD_READ_FAILED.text, retryable: true });

function trackRead(result: Promise<unknown>, reads: Set<() => void>) {
  return new Promise((resolve, reject) => {
    const expire = () => reject(failure());
    reads.add(expire);
    result.then(value => {
      reads.delete(expire);
      resolve(value);
    }, (error: unknown) => {
      reads.delete(expire);
      reject(error instanceof Error ? error : failure());
    });
  });
}

type DayInput = Parameters<DashboardClient["subscribeDay"]>[0];

function openingDay(client: DashboardClient, input: DayInput, expiries: Set<() => void> | undefined, deferred: { opens: Set<() => void>; error: DashboardClientError }) {
  let subscription: ReturnType<DashboardClient["subscribeDay"]> | undefined;
  let run = input.run;
  const open = () => {
    if (document.visibilityState === "hidden") {
      document.addEventListener("visibilitychange", open, { once: true });
      return;
    }
    subscription = client.subscribeDay({
      ...input, run,
      onDay: (...args) => {
        expiries?.delete(expire);
        input.onDay(...args);
      },
      onState: state => {
        if (state.state === "stopped") expiries?.delete(expire);
        input.onState(state);
      },
    });
  };
  function expire() {
    document.removeEventListener("visibilitychange", open);
    if (subscription) subscription.close();
    else deferred.opens.add(open);
    input.onState({ state: "stopped", error: subscription ? failure() : deferred.error });
  }
  if (expiries) {
    expiries.add(expire);
    open();
  } else expire();
  return {
    select(next: string | undefined) {
      run = next;
      subscription?.select(next);
    },
    close() {
      document.removeEventListener("visibilitychange", open);
      expiries?.delete(expire);
      deferred.opens.delete(open);
      subscription?.close();
    },
  };
}

export function startupDeadlineClient(client: DashboardClient, previous?: { readonly reads: Set<() => void> }) {
  let phase: "opening" | "expired" | "revealed" = "opening";
  const expiries = new Set<() => void>();
  const deferred = { opens: new Set<() => void>(), error: failure() };
  expiredOpeningReads.set(deferred.error, new WeakSet());
  const reads = previous?.reads ?? new Set<() => void>();
  const wrap = (key: PropertyKey, value: unknown): unknown => {
    if (typeof value !== "function") return value;
    const call = value as (...args: unknown[]) => unknown;
    if (key === "subscribeDay") return (input: DayInput) => phase === "revealed"
      ? client.subscribeDay(input) : openingDay(client, input, phase === "opening" ? expiries : undefined, deferred);
    if (!FIRST_SCREEN_READS.has(String(key))) return (...args: unknown[]) => call.apply(client, args);
    return (...args: unknown[]) => {
      if (phase === "expired" && ANALYTICS_READS.has(String(key))) return Promise.reject(deferred.error);
      const result = call.apply(client, args);
      return result instanceof Promise ? trackRead(result, reads) : result;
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
    expire: () => {
      if (phase !== "opening") return;
      phase = "expired";
      for (const expire of [...expiries, ...reads]) expire();
      expiries.clear();
      reads.clear();
    },
    end: () => {
      phase = "revealed";
      expiries.clear();
      for (const open of deferred.opens) open();
      deferred.opens.clear();
    },
    pending: () => phase === "opening",
  };
}
