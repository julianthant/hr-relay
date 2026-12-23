import { useCallback, useEffect, useRef, useState } from "react";
import { usePersonPreferences } from "../../../lib/person-preferences.js";
import type { SettingsSaveProblem } from "./settings-attempt-model.js";

export function useSaveProblem(whenClosed?: (problem: SettingsSaveProblem) => void) {
  const [title, setTitle] = useState<string>();
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  const report = (problem: SettingsSaveProblem): void => {
    if (open.current) setTitle(problem.title);
    else whenClosed?.(problem);
  };
  const clear = useCallback((): void => setTitle(undefined), []);
  return { title, report, clear };
}

export function useSettingsSaveProblem(section: string, whenClosed?: (problem: SettingsSaveProblem) => void) {
  const { title, report, clear } = useSaveProblem(whenClosed);
  const { problem } = usePersonPreferences();
  const known = useRef(problem);
  const [preference, setPreference] = useState<string>();
  useEffect(() => {
    if (problem === known.current) return;
    known.current = problem;
    setPreference(problem);
  }, [problem]);
  useEffect(() => {
    clear();
    setPreference(undefined);
  }, [section, clear]);
  return { title: title ?? preference, report, clear };
}
