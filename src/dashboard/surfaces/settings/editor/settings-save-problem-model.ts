import { useState, type RefObject } from "react";
import { usePersonPreferences } from "../../../lib/person-preferences.js";
import type { SettingsSaveProblem } from "./settings-attempt-model.js";

export function useSaveProblem(page: RefObject<HTMLElement | null>, whenClosed?: (problem: SettingsSaveProblem) => void) {
  const [title, setTitle] = useState<string>();
  const report = (problem: SettingsSaveProblem): void => {
    if (page.current !== null) setTitle(problem.title);
    else whenClosed?.(problem);
  };
  const clear = (): void => setTitle(undefined);
  return { title, report, clear };
}

export function useSettingsSaveProblem(page: RefObject<HTMLElement | null>, section: string, whenClosed?: (problem: SettingsSaveProblem) => void) {
  const { title, report, clear } = useSaveProblem(page, whenClosed);
  const { problem } = usePersonPreferences();
  const [seen, setSeen] = useState<Readonly<{ section: string; problem: string | undefined; preference?: string | undefined }>>({ section, problem });
  if (seen.section !== section) {
    clear();
    setSeen({ section, problem });
  } else if (seen.problem !== problem) {
    setSeen({ section, problem, preference: problem });
  }
  return { title: title ?? seen.preference, report, clear };
}
