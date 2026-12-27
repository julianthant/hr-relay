import { useState } from "react";
import { Tooltip } from "../../ds/ui.js";
import { AssistantMark } from "./assistant-mark.js";
import { assistantOpen, useAssistantProposals, useAssistantMarkState, useAssistantOpen } from "./assistant-launcher-model.js";
import { createLauncherPlace } from "./assistant-launcher-place.js";
import { shortcutLabel, useShortcutPreferences } from "../settings/navigation/keyboard-preferences-model.js";
import "./assistant-launcher.css";

export function AssistantLauncher({ profileId, priorityNotifications = 0 }: { profileId?: string; priorityNotifications?: number }) {
  const open = useAssistantOpen(), needs = priorityNotifications + useAssistantProposals(), state = useAssistantMarkState(needs);
  const chord = useShortcutPreferences().bindings.assistant[0];
  const [held, setHeld] = useState(false);
  const [{ endsDrag, ...place }] = useState(() => createLauncherPlace(profileId, setHeld));
  return <Tooltip content="Assistant" shortcut={chord && shortcutLabel(chord)} {...(held ? { open: false } : {})}>
    <button type="button" data-assistant-launcher className="assistant-launcher"
      aria-label={needs > 0 ? `Assistant, ${String(needs)} needs you` : "Assistant"} aria-expanded={open} aria-controls="hub-shell-assistant"
      aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight Home"
      data-held={held || undefined} tabIndex={open ? -1 : undefined} {...place} onClick={event => { if (!endsDrag(event)) assistantOpen.toggle(); }}>
      {state === "idle"
        ? <svg aria-hidden viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth={1.75}><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="3" /></svg>
        : <AssistantMark direction="orbit" state={state} size={20} />}
    </button>
  </Tooltip>;
}
