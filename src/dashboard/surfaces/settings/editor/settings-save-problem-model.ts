import { useState, type RefObject } from "react";
import { usePersonPreferences } from "../../../lib/person-preferences.js";
import type { SettingsSaveProblem } from "./settings-attempt-model.js";

type ShownProblem = Readonly<{ attempt: number; title?: string }>;

export type SettingsSaveProblemRow = Readonly<{ report: (problem: SettingsSaveProblem) => void; clear: () => void }>;

export function useSettingsSaveProblem(page: RefObject<HTMLElement | null>, section: string, whenClosed?: (problem: SettingsSaveProblem) => void) {
  const { problem } = usePersonPreferences();
  const [shown, setShown] = useState<ShownProblem>({ attempt: 0 });
  const [seen, setSeen] = useState(section);
  const clear = (): void => setShown(({ attempt }) => ({ attempt }));
  if (seen !== section) {
    clear();
    setSeen(section);
  }
  const report = (failure: SettingsSaveProblem): void => {
    if (failure.key === "settings-save" && failure.title === "Could not confirm the save") return;
    if (page.current !== null) setShown(({ attempt }) => ({ attempt: attempt + 1, title: failure.title }));
    else whenClosed?.(failure);
  };
  return { attempt: shown.attempt, title: problem ?? shown.title, report, clear };
}
