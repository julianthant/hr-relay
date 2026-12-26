import { useState, type RefObject } from "react";
import { usePersonPreferences } from "../../../lib/person-preferences.js";
import type { SettingsSaveProblem } from "./settings-attempt-model.js";

type ShownProblem = Readonly<{ attempt: number; title?: string; preference?: boolean }>;

export type SettingsSaveProblemRow = Readonly<{ report: (problem: SettingsSaveProblem) => void; clear: () => void }>;

export function useSettingsSaveProblem(page: RefObject<HTMLElement | null>, section: string, whenClosed?: (problem: SettingsSaveProblem) => void) {
  const { problem } = usePersonPreferences();
  const [shown, setShown] = useState<ShownProblem>({ attempt: 0 });
  const [seen, setSeen] = useState<Readonly<{ section: string; problem: string | undefined }>>({ section, problem });
  const show = (title: string, preference: boolean): void => setShown(({ attempt }) => ({ attempt: attempt + 1, title, preference }));
  const clear = (): void => setShown(({ attempt }) => ({ attempt }));
  if (seen.section !== section) {
    clear();
    setSeen({ section, problem });
  } else if (seen.problem !== problem) {
    if (problem !== undefined) show(problem, true);
    else if (shown.preference === true) clear();
    setSeen({ section, problem });
  }
  const report = (failure: SettingsSaveProblem): void => {
    if (page.current !== null) show(failure.title, false);
    else whenClosed?.(failure);
  };
  return { attempt: shown.attempt, title: shown.title, report, clear };
}
