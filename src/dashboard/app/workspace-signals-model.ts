import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { preloadable } from "../lib/preloadable.js";
import type { DashboardClient } from "../client/index.js";
import { readWithDeadline } from "../client/read-deadline.js";
import { observeResource } from "../state/async-resource.js";
import { buildSettingsNav, resolveSettingsSection } from "../surfaces/settings/settings-model.js";
import { assistantNeeds } from "../surfaces/shell/assistant-launcher-model.js";
import { preflightAttention } from "./commands/preflight-attention.js";
import type { ActiveTakeover, AppRouteState } from "./navigation/url-state.js";
import { STARTUP_READ_DEADLINE_MS } from "./startup/first-screen.js";

const TAKEOVER_PAGES: Readonly<Partial<Record<ActiveTakeover, string>>> = Object.freeze({ archive: "Archive", activity: "Analytics", explore: "Explorer" });

export const runLaunchHost = preloadable(() => import("../surfaces/run-start/run-launch.js").then(module => module.RunLaunchHost));
export const renameRunDialog = preloadable(() => import("../surfaces/run-detail/identity/run-identity.js").then(module => module.RenameRunDialog));
export const setupScreen = preloadable(() => import("../surfaces/shell/onboarding.js").then(module => module.SetupScreen));

export function pageName(takeover: ActiveTakeover, route: AppRouteState, workflowLabel: string | undefined): string {
  if (takeover === "settings") {
    const section = resolveSettingsSection(buildSettingsNav(), route.settings ?? "");
    return section.state === "open" ? section.entry.label : "Settings";
  }
  const page = TAKEOVER_PAGES[takeover];
  if (page !== undefined) return page;
  if (route.start) return route.view?.launchSource || route.view?.launchRerun ? "Rerun" : "Run";
  return workflowLabel ?? "Dashboard";
}

export function useDialogPreload(revealed: boolean): void {
  useEffect(() => {
    if (!revealed) return;
    for (const screen of [runLaunchHost, renameRunDialog]) screen.preload().catch((error: unknown) => { window.reportError(error); });
  }, [revealed]);
}

type SetupCode = "loading" | "ready" | "failed";

const loadSetupCode = () => readWithDeadline(() => setupScreen.preload(), "DASHBOARD_READ_FAILED", STARTUP_READ_DEADLINE_MS);
const subscribeToNothing = () => () => undefined;

function createSetupCode() {
  let failed = false;
  const snapshot = (): SetupCode => {
    if (setupScreen.ready()) return "ready";
    return failed ? "failed" : "loading";
  };
  const subscribe = (changed: () => void) => observeResource(loadSetupCode, changed, error => {
    window.reportError(error);
    failed = true;
    changed();
  });
  return { snapshot, subscribe };
}

export function useSetupCode(wanted: boolean): SetupCode {
  const [code] = useState(createSetupCode);
  return useSyncExternalStore(wanted ? code.subscribe : subscribeToNothing, code.snapshot);
}

export function usePreflightAttention(client: DashboardClient) {
  const [notice, setNotice] = useState<{ client: DashboardClient; sentence: string }>();
  const shown = useRef(new Set<string>());
  useEffect(() => observeResource(() => client.readPreflight(), wire => {
    if (wire.state !== "present") return;
    const attention = preflightAttention(wire.report);
    if (attention === undefined) return;
    const key = `${wire.report.configFingerprint}:${wire.report.descriptorFingerprint ?? ""}:${wire.report.checkedAt}`;
    if (shown.current.has(key)) return;
    shown.current.add(key);
    setNotice({ client, ...attention });
  }, () => setNotice({ client, sentence: "Could not load checks" })), [client]);
  return notice?.client === client ? { sentence: notice.sentence, onDismiss: () => setNotice(undefined) } : undefined;
}

export function useWindowSignals(page: string, priorityNotifications: number): void {
  useEffect(() => { document.title = `${page} — Relay`; }, [page]);
  useEffect(() => { assistantNeeds.report(priorityNotifications); }, [priorityNotifications]);
}
