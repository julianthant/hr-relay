import { useCallback, useMemo } from "react";
import type { DashboardClient } from "../../../client/index.js";
import { useOptionalDashboardClient } from "../../../state/client-context-model.js";
import type { LogField, LogScreenshot, LogStep } from "../logs/log-feed-model.js";
import { screenshotsOf } from "../logs/log-feed-text.js";
import { captureIdentity } from "../logs/log-screenshots-model.js";
import type { RosterComparison } from "../logs/roster-comparison-model.js";
import { keepPanelFocus } from "../run-view-model.js";

type RunDataField = Readonly<Pick<LogField, "id" | "kind" | "label" | "value" | "mark" | "unread">>;
export type RunDataGroup = Readonly<{
  id: string; title: string; system?: string; fields: readonly RunDataField[]; roster?: RosterComparison; screenshots: readonly LogScreenshot[];
}>;
export type RunSummary = Readonly<{ facts: readonly Readonly<{ label: string; value: string }>[]; factsUnavailable?: boolean; ended: boolean }>;

export const NO_SUMMARY: RunSummary = { facts: [], ended: false };

const MISSING_SCREENSHOT = "Screenshot unavailable.";

function missesScreenshot(steps: readonly LogStep[]): boolean {
  return steps.some(({ entries }) => entries.some(entry => entry.kind === "note" ? entry.message === MISSING_SCREENSHOT
    : entry.kind === "decision" && entry.decision.unavailableCapture === MISSING_SCREENSHOT));
}

export function emptyDataTitle({ factsUnavailable, ended }: RunSummary, steps: readonly LogStep[]): string {
  const missing = missesScreenshot(steps);
  if (factsUnavailable) return missing ? "Key facts and screenshot unavailable" : "Key facts unavailable";
  if (missing) return "Screenshot unavailable";
  return ended ? "No data to show" : "No data to show yet";
}

function recordedFields({ entries }: LogStep): readonly RunDataField[] {
  const shown = new Set<string>();
  return entries.flatMap(entry => entry.kind === "fields" ? entry.fields : []).flatMap(({ id, kind, label, value, mark, unread }) => {
    const key = JSON.stringify([kind, label, value, mark]);
    if (kind === "compute" || shown.has(key)) return [];
    shown.add(key);
    return [{ id, kind, label, value, ...(mark !== undefined && { mark }), ...(unread && { unread }) }];
  });
}

const waitingRoster = ({ entries }: LogStep): RosterComparison | undefined =>
  entries.flatMap(entry => entry.kind === "decision" ? entry.decision.rosterComparison ?? [] : []).at(-1);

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
    const fields = recordedFields(step), roster = waitingRoster(step), screenshots = newScreenshots(step, shown);
    return fields.length === 0 && roster === undefined && screenshots.length === 0 ? []
      : [{ id: step.id, title: step.title, ...(step.system !== undefined && { system: step.system }), fields, ...(roster !== undefined && { roster }), screenshots }];
  });
}

type LoadedImage = Readonly<{ source: string; image: Awaited<ReturnType<DashboardClient["fetchAuthenticatedResource"]>> }>;

function shownSources(steps: readonly LogStep[]): readonly string[] {
  const shown = new Set<string>();
  return steps.flatMap(step => newScreenshots(step, shown).map(({ src }) => src));
}

function createRunDataMemory(client: DashboardClient | undefined) {
  let top = 0, away = false;
  let sources: readonly string[] = [];
  let kept: LoadedImage[] = [];
  const keepOrRelease = (loaded: LoadedImage) => {
    const shown = sources.filter(source => source === loaded.source).length;
    if (kept.filter(({ source }) => source === loaded.source).length < shown) kept.push(loaded);
    else loaded.image.release();
  };
  const dropUnshown = () => {
    const before = kept;
    kept = [];
    before.forEach(keepOrRelease);
  };
  const take = (source: string) => {
    const index = kept.findIndex(loaded => loaded.source === source);
    return index < 0 ? undefined : kept.splice(index, 1)[0].image;
  };
  return {
    client: client && { ...client, async fetchAuthenticatedResource(source: string, signal: AbortSignal) {
      await Promise.resolve();
      signal.throwIfAborted();
      const image = take(source) ?? await client.fetchAuthenticatedResource(source, signal);
      return { url: image.url, release: () => away ? keepOrRelease({ source, image }) : image.release() };
    } },
    follow(steps: readonly LogStep[]) {
      sources = shownSources(steps);
      dropUnshown();
      return () => {
        sources = [];
        queueMicrotask(dropUnshown);
      };
    },
    attach: (node: HTMLElement | null) => {
      if (node === null) return undefined;
      away = false;
      node.scrollTop = top;
      const moveFocus = keepPanelFocus(node);
      return () => {
        top = node.scrollTop;
        away = true;
        moveFocus();
      };
    },
  };
}

export type RunDataMemory = ReturnType<typeof createRunDataMemory>;

export function useRunDataMemory(steps: readonly LogStep[]) {
  const client = useOptionalDashboardClient();
  const memory = useMemo(() => createRunDataMemory(client), [client]);
  const followSteps = useCallback((node: HTMLElement | null) => node === null ? undefined : memory.follow(steps), [memory, steps]);
  return { memory, followSteps };
}
