import { createElement, Fragment, type ComponentProps } from "react";
import { act } from "react";
import { SessionPanel as Console, SessionsProvider } from "../../../../src/dashboard/surfaces/sessions/session-panel.js";
import { SessionRailControls } from "../../../../src/dashboard/surfaces/sessions/session-rail-controls.js";

type HostProps = Omit<ComponentProps<typeof SessionsProvider>, "children"> & ComponentProps<typeof Console>;

/** The sidebar controls and the console inside the provider that reads the workers, as the dashboard composes them. */
export function SessionPanel({ open, onOpenChange, ...provider }: HostProps) {
  return createElement(SessionsProvider, { ...provider, children: createElement(Fragment, null, createElement(SessionRailControls, { open, onOpenChange }), createElement(Console, { open, onOpenChange })) });
}

/** Ended workers sit behind a toggle; this opens it when there is one. */
export async function showEnded(): Promise<void> {
  const toggle = [...document.querySelectorAll("button")].find(button => /^Show \d+ ended$/.test(button.textContent ?? ""));
  if (toggle !== undefined) await act(async () => toggle.click());
}
