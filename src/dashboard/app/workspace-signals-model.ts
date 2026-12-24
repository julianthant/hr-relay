import { useEffect, useRef } from "react";
import { preloadable } from "../lib/preloadable.js";
import type { DashboardClient } from "../client/index.js";
import { buildSettingsNav, resolveSettingsSection } from "../surfaces/settings/settings-model.js";
import { assistantNeeds } from "../surfaces/shell/assistant-launcher-model.js";
import { preflightAttentionToast } from "./commands/preflight-attention-toast.js";
import type { ActiveTakeover, AppRouteState } from "./navigation/url-state.js";
import type { ShowToast } from "./workspace-input.js";

const TAKEOVER_PAGES: Readonly<Partial<Record<ActiveTakeover, string>>> = Object.freeze({ archive: "Archive", activity: "Analytics", explore: "Explorer", intake: "Edit Data" });

export const runLaunchHost = preloadable(() => import("../surfaces/run-start/run-launch.js").then(module => module.RunLaunchHost));
export const renameRunDialog = preloadable(() => import("../surfaces/run-detail/identity/run-identity.js").then(module => module.RenameRunDialog));
export const signInPage = preloadable(() => import("../surfaces/shell/setup-screens.js").then(module => module.Onboarding));
export const duoSetupPage = preloadable(() => import("../surfaces/shell/setup-screens.js").then(module => module.OnboardingSetup));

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
    for (const screen of [runLaunchHost, renameRunDialog, signInPage, duoSetupPage]) screen.preload().catch((error: unknown) => { window.reportError(error); });
  }, [revealed]);
}

export function usePreflightAttention(client: DashboardClient, toast: ShowToast): void {
  const shown = useRef(new Set<string>());
  useEffect(() => {
    let active = true;
    void (async () => {
      let wire: Awaited<ReturnType<typeof client.readPreflight>>;
      try { wire = await client.readPreflight(); }
      catch { return; }
      if (!active || wire.state !== "present") return;
      const attention = preflightAttentionToast(wire.report);
      if (attention === undefined) return;
      const key = `${wire.report.configFingerprint}:${wire.report.descriptorFingerprint ?? ""}:${wire.report.checkedAt}`;
      if (shown.current.has(key)) return;
      shown.current.add(key);
      toast({ tone: attention.tone, title: attention.title });
    })();
    return () => { active = false; };
  }, [client, toast]);
}

export function useWindowSignals(page: string, priorityNotifications: number): void {
  useEffect(() => { document.title = `${page} — Relay`; }, [page]);
  useEffect(() => { assistantNeeds.report(priorityNotifications); }, [priorityNotifications]);
}
