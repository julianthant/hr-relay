import type { BrowserMode, StartPriority } from "./run-start-model.js";
import type { CheckPick, LaunchDraft, ReferenceSelection } from "./run-launch-draft-model.js";

const omit = <T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([entry]) => entry !== key));

export function changeText(draft: LaunchDraft, text: string): LaunchDraft {
  return { ...draft, text, sourceInputUnchanged: false };
}

export function effectivePriority(choice: StartPriority | undefined, people: number): StartPriority {
  return choice ?? (people > 1 ? "bulk" : "interactive");
}

export function changePriority(draft: LaunchDraft, priority: StartPriority): LaunchDraft { return { ...draft, priority }; }
export function changeDryRun(draft: LaunchDraft, dryRunRequested: boolean): LaunchDraft { return { ...draft, dryRunRequested }; }
export function changeBrowserMode(draft: LaunchDraft, browserMode: BrowserMode): LaunchDraft { return { ...draft, browserMode }; }

export function setLaunchField(draft: LaunchDraft, key: string, value: string): LaunchDraft {
  return { ...draft, launchFields: { ...draft.launchFields, [key]: value } };
}

export function pickReference(draft: LaunchDraft, typeId: string, libraryId: string): LaunchDraft {
  return { ...draft, referenceDrafts: { ...draft.referenceDrafts, [typeId]: { libraryId } }, referenceSelections: omit(draft.referenceSelections, typeId) };
}

export function pickWorksheet(draft: LaunchDraft, typeId: string, selection: ReferenceSelection): LaunchDraft {
  return { ...draft, referenceSelections: { ...draft.referenceSelections, [typeId]: selection } };
}

export function removeReference(draft: LaunchDraft, typeId: string): LaunchDraft {
  return { ...draft, referenceDrafts: omit(draft.referenceDrafts, typeId), referenceSelections: omit(draft.referenceSelections, typeId) };
}

export function pickCheck(draft: LaunchDraft, libraryId: string, pick: CheckPick): LaunchDraft {
  return { ...draft, checkPicks: { ...draft.checkPicks, [libraryId]: pick } };
}

export function removeCheck(draft: LaunchDraft, libraryId: string): LaunchDraft {
  return { ...draft, checkPicks: omit(draft.checkPicks, libraryId) };
}
