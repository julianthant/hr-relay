import type { LogField, LogStep } from "../logs/log-feed-model.js";

export type RunDataField = Readonly<Pick<LogField, "id" | "kind" | "label" | "value" | "mark" | "unread">>;
export type RunDataGroup = Readonly<{ id: string; title: string; system?: string; fields: readonly RunDataField[] }>;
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

export function runDataGroups(steps: readonly LogStep[]): readonly RunDataGroup[] {
  return steps.flatMap(step => {
    const fields = recordedFields(step);
    return fields.length === 0 ? [] : [{ id: step.id, title: step.title, ...(step.system !== undefined && { system: step.system }), fields }];
  });
}
