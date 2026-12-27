import { useCallback, useMemo, useState, type ContextType } from "react";
import type { ServedDraftsContext } from "./log-decision-model.js";
import { keepUnchanged, openingStep, visualLogSteps, type KeptLog, type LogStep } from "./log-feed-model.js";
import { BLOCK_ENTRIES, screenshotBlocks } from "./log-feed-text.js";

const LOG_WINDOW_FROM = 200;

function blockStarts(steps: readonly LogStep[]): readonly number[] {
  const starts = [0];
  for (const step of steps) starts.push(starts[starts.length - 1] + Math.ceil(step.entries.length / BLOCK_ENTRIES));
  return starts;
}

type FeedMemory = Readonly<{ drafts: NonNullable<ContextType<typeof ServedDraftsContext>>; kept: KeptLog }>;

export function useFeedSteps(steps: readonly LogStep[]) {
  const [{ drafts, kept }] = useState<FeedMemory>(() => ({ drafts: new Map(), kept: { entries: new Map(), steps: new Map() } }));
  return useMemo(() => {
    const visual = keepUnchanged(visualLogSteps(steps), kept);
    const many = visual.length > LOG_WINDOW_FROM;
    return { drafts, visual, many, opening: openingStep(visual), starts: blockStarts(visual), stops: screenshotBlocks(visual),
      long: many || visual.reduce((count, step) => count + step.entries.length, 0) > LOG_WINDOW_FROM };
  }, [steps, kept, drafts]);
}

export function useFeedBrowsing() {
  const [browsing, setBrowsing] = useState(false);
  const watchReverseTab = useCallback((end: HTMLDivElement | null) => {
    if (!end) return undefined;
    const enter = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || !event.shiftKey || !(event.target instanceof Node)) return;
      if (end.compareDocumentPosition(event.target) & Node.DOCUMENT_POSITION_FOLLOWING) setBrowsing(true);
    };
    document.addEventListener("keydown", enter);
    return () => document.removeEventListener("keydown", enter);
  }, []);
  return [browsing, setBrowsing, watchReverseTab] as const;
}

export function feedReach({ many, long, stops }: ReturnType<typeof useFeedSteps>, needle: string, browsing: boolean) {
  const entering = many && !needle && !browsing;
  const reach = entering && stops.length === 0 ? "listed" : long ? "near" : "every";
  return { reach, entering, stops: entering ? [] : stops } as const;
}
