import { useLayoutEffect, type ReactNode } from "react";
import { useHubMotion } from "../../../../../../src/dashboard/ds/theme/motion.js";
import { ToastProvider, TooltipProvider } from "../../../../../../src/dashboard/ds/ui.js";
import { DEMO_THEME_ATTR } from "../../../../../../src/dashboard/ds/theme/theme.js";
import { OperatorLabelContext } from "../../../../../../src/dashboard/state/operator-label.js";
import { PersonPreferencesContext, type PersonPreferencesPort } from "../../../../../../src/dashboard/lib/person-preferences.js";
import { createPersonPreferences } from "../../../../../../src/dashboard/state/person-preferences-model.js";
import { NEUTRAL_PERSON_PREFERENCES } from "../../../../../../src/models/config/person-preferences.js";

const STILL = createPersonPreferences("preview", { ...NEUTRAL_PERSON_PREFERENCES, theme: "dark", animations: false });
const ANIMATED = createPersonPreferences("preview", { ...NEUTRAL_PERSON_PREFERENCES, theme: "dark", animations: true });

function ThemeRoot({ children, theme, mac, holdToasts }: { holdToasts: boolean; mac: boolean; children: ReactNode; theme: "dark" | "light" }) {
  useHubMotion();
  useLayoutEffect(() => { for (const node of [document.documentElement, document.body]) node.setAttribute(DEMO_THEME_ATTR, theme); }, [theme]);
  return <div data-app-root="" data-mac-window={mac || undefined} data-demo-theme={theme}
    className="flex h-screen min-h-[var(--ds-h-desktop-min)] min-w-[var(--ds-w-desktop-min)] flex-col overflow-hidden bg-[color:var(--ds-surface-page)] text-[color:var(--ds-fg)]">
    <TooltipProvider><ToastProvider hold={holdToasts}>
      <div className="dashboard-shell relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="dashboard-workspace relative flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      </div>
    </ToastProvider></TooltipProvider>
  </div>;
}

export function StoryFrame({ children, animated = false, holdToasts = true, theme = "dark", mac = false, preferences }: {
  mac?: boolean;
  children: ReactNode;
  animated?: boolean;
  holdToasts?: boolean;
  theme?: "dark" | "light";
  preferences?: PersonPreferencesPort;
}) {
  return <PersonPreferencesContext.Provider value={preferences ?? (animated ? ANIMATED : STILL)}>
    <OperatorLabelContext.Provider value="Sam Rivera"><ThemeRoot holdToasts={holdToasts} theme={theme} mac={mac}>{children}</ThemeRoot></OperatorLabelContext.Provider></PersonPreferencesContext.Provider>;
}
