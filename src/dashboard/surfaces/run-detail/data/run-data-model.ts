import type { LogField, LogScreenshot, LogStep } from "../logs/log-feed-model.js";
import { screenshotsOf } from "../logs/log-feed-text.js";
import { captureIdentity } from "../logs/log-screenshots-model.js";

type RunDataField = Readonly<Pick<LogField, "id" | "kind" | "label" | "value" | "mark" | "unread">>;
export type RunDataGroup = Readonly<{ id: string; title: string; system?: string; fields: readonly RunDataField[]; screenshots: readonly LogScreenshot[] }>;
export type RunSummary = Readonly<{ facts: readonly Readonly<{ label: string; value: string }>[]; ended: boolean }>;

export const NO_SUMMARY: RunSummary = { facts: [], ended: false };

function recordedFields({ entries }: LogStep): readonly RunDataField[] {
  const shown = new Set<string>();
  return entries.flatMap(entry => entry.kind === "fields" ? entry.fields : []).flatMap(({ id, kind, label, value, mark, unread }) => {
    const key = JSON.stringify([kind, label, value, mark]);
    if (kind === "compute" || shown.has(key)) return [];
    shown.add(key);
    return [{ id, kind, label, value, ...(mark !== undefined && { mark }), ...(unread && { unread }) }];
  });
}

function newScreenshots({ entries }: LogStep, shown: Set<string>): readonly LogScreenshot[] {
  return entries.flatMap(entry => screenshotsOf(entry) ?? []).filter(screenshot => {
    const identity = captureIdentity(screenshot), repeated = shown.has(identity);
    shown.add(identity);
    return !repeated;
  });
}

export function runDataGroups(steps: readonly LogStep[]): readonly RunDataGroup[] {
  const shown = new Set<string>();
  return steps.flatMap(step => {
    const fields = recordedFields(step), screenshots = newScreenshots(step, shown);
    return fields.length === 0 && screenshots.length === 0 ? []
      : [{ id: step.id, title: step.title, ...(step.system !== undefined && { system: step.system }), fields, screenshots }];
  });
}
