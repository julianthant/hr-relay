import { useContext, type ReactNode } from "react";
import { useHubMotion } from "../ds/theme/motion.js";
import { ToastProvider, TooltipProvider } from "../ds/ui.js";
import { useDemoTheme } from "../ds/theme/theme.js";
import { PersonPreferencesContext } from "../lib/person-preferences.js";
import { useDashboardClient } from "../state/client-context-model.js";
import type { PersonPreferencesOwner } from "../state/person-preferences-model.js";
import { ChatGptAccountContext } from "../surfaces/settings/general/chatgpt-account-model.js";
import { MacWindowContext } from "../surfaces/shell/mac-window-model.js";
import { PreflightOcrContext } from "../surfaces/settings/preflight/preflight-ocr-model.js";
import { DashboardScreen } from "./dashboard-screen.js";
import { useDashboardRouting, useDashboardSession, useSessionPreferences, type DashboardSession } from "./dashboard-session-model.js";
import { useQueueView } from "./queue-view-model.js";
import { productWorkflowComposition } from "./workflow-sources.js";
import type { ComposeWorkflows } from "./workspace-input.js";

function AccountPorts({ owner, children }: { owner: DashboardSession["owner"]; children: ReactNode }) {
  const inheritedAccount = useContext(ChatGptAccountContext);
  const inheritedOcr = useContext(PreflightOcrContext);
  return (
    <ChatGptAccountContext.Provider value={owner?.port ?? inheritedAccount}>
      <PreflightOcrContext.Provider value={owner?.ocr ?? inheritedOcr}>{children}</PreflightOcrContext.Provider>
    </ChatGptAccountContext.Provider>
  );
}

export function DashboardApp({ workflowComposition = productWorkflowComposition, previewPreferences }: { previewPreferences?: PersonPreferencesOwner; workflowComposition?: ComposeWorkflows }) {
  const session = useDashboardSession(useDashboardClient());
  const navigation = useDashboardRouting(session);
  const preferences = useSessionPreferences(session, previewPreferences);
  useHubMotion(preferences);
  const { theme, toggleTheme } = useDemoTheme(preferences);
  const queueView = useQueueView(navigation.route, navigation.setRoute);
  const mac = useContext(MacWindowContext);
  return (
    <PersonPreferencesContext.Provider value={preferences}>
      <div
        data-app-root=""
        data-mac-window={mac || undefined}
        data-demo-theme={theme}
        className="flex h-screen min-h-[var(--ds-h-desktop-min)] min-w-[var(--ds-w-desktop-min)] flex-col overflow-hidden bg-[color:var(--ds-surface-page)] text-[color:var(--ds-fg)]"
      >
        <AccountPorts owner={session.owner}>
          <TooltipProvider delayDuration={200}>
            <ToastProvider>
              <DashboardScreen session={session} navigation={navigation} preferences={preferences} workflowComposition={workflowComposition}
                appearance={{ theme, onToggleTheme: toggleTheme }} queueView={queueView} />
            </ToastProvider>
          </TooltipProvider>
        </AccountPorts>
      </div>
    </PersonPreferencesContext.Provider>
  );
}
