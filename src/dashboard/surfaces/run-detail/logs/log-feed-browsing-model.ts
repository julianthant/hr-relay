import { useCallback, useMemo, useState, type ContextType } from "react";
import type { ServedDraftsContext } from "./log-decision-model.js";
import { keepUnchanged, openingStep, visualLogSteps, type DecisionArrival, type FeedOpening, type KeptLog, type LogStep } from "./log-feed-model.js";
import { blockCount, screenshotBlocks, screenshotsIn } from "./log-feed-text.js";
import { sameSecondNames } from "./log-screenshots-model.js";

const LOG_WINDOW_FROM = 200;

function blockStarts(steps: readonly LogStep[]): readonly number[] {
  const starts = [0];
  for (const step of steps) starts.push(starts[starts.length - 1] + blockCount(step));
  return starts;
}

type FeedMemory = Readonly<{ drafts: NonNullable<ContextType<typeof ServedDraftsContext>>; kept: KeptLog }>;

export function useFeedSteps(steps: readonly LogStep[]) {
  const [{ drafts, kept }] = useState<FeedMemory>(() => ({ drafts: new Map(), kept: { entries: new Map(), steps: new Map() } }));
  return useMemo(() => {
    const visual = keepUnchanged(visualLogSteps(steps), kept);
    const many = visual.length > LOG_WINDOW_FROM;
    return { drafts, visual, many, opening: openingStep(visual), starts: blockStarts(visual), stops: screenshotBlocks(visual),
      captureNames: sameSecondNames(screenshotsIn(visual)), long: many || visual.reduce((count, step) => count + step.entries.length, 0) > LOG_WINDOW_FROM };
  }, [steps, kept, drafts]);
}

export function useFeedBrowsing() {
  const [browsing, setBrowsing] = useState<boolean | string>(false);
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

export function feedReach({ many, long, stops }: ReturnType<typeof useFeedSteps>, needle: string, browsing: boolean | string) {
  const entering = many && !needle && browsing === false;
  const reach = entering && stops.length === 0 ? "listed" : long ? "near" : "every";
  return { reach, entering, sparse: many && !needle && reach === "near", stops: entering ? [] : stops } as const;
}

type FeedStart = Readonly<{ arrival?: DecisionArrival; initialStepId?: string; openingReady: boolean }>;

export function feedOpening({ visual, opening }: ReturnType<typeof useFeedSteps>, { arrival, initialStepId, openingReady }: FeedStart) {
  const target = visual.find(step => step.id === arrival?.stepId)?.id ?? initialStepId ?? opening;
  const at: FeedOpening = { stepId: openingReady ? target : null, arrival: arrival?.count ?? 0 };
  return { target, at };
}
