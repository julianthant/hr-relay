import { fieldValueParts } from "../../shared/steps/field-row-model.js";
import type { LogDecision } from "./log-decision-model.js";
import type { LogEntry, LogScreenshot, LogStep } from "./log-feed-model.js";
import { captureKindLabel, FULL_FORM_HINT, submitPresentation } from "./log-screenshots-model.js";

export const BLOCK_ENTRIES = 20;
const LINE_HEIGHT = 41;
const LINE_GAP = 12;

export const onlyScreenshots = (decision: LogDecision): boolean => decision.title === "Screenshot" && decision.state === "recorded" && decision.screenshots !== undefined;

export const alwaysDrawn = (entries: readonly LogEntry[]): boolean => entries.some(entry => entry.kind === "decision"
  ? !onlyScreenshots(entry.decision) : entry.kind === "note" && (entry.captureFailure !== undefined || entry.announce === true));

export const gapHeight = (entries: readonly LogEntry[]): number => entries.reduce((lines, entry) => lines + (entry.kind === "fields" ? entry.fields.length : 1), 0) * LINE_HEIGHT - LINE_GAP;

function screenshotTexts(screenshots: readonly LogScreenshot[] = []): string[] {
  const submit = submitPresentation(screenshots) !== undefined;
  return screenshots.flatMap(({ system = "Capture", kind, label, time }) => [...(submit ? [] : [system, captureKindLabel(kind)]),
    ...(kind === "form" ? [FULL_FORM_HINT] : []), label ?? time, ...(submit ? [time] : [])]);
}

function drawnTexts(entry: LogEntry, timed: boolean): string[] {
  switch (entry.kind) {
    case "note": return timed ? [entry.time, entry.message] : [entry.message];
    case "click": return [entry.label, ...screenshotTexts(entry.screenshots)];
    case "decision": return screenshotTexts(entry.decision.screenshots);
    case "fields": return [entry.title ?? "", ...entry.fields.flatMap(field => [field.label, ...fieldValueParts(field.value), field.mark ?? ""]),
      ...(entry.result ? ["Read result", entry.result] : []), ...screenshotTexts(entry.screenshots)];
  }
}

export function undrawnMatches(step: LogStep, from: number, needle: string, hidden: (noteId: string) => boolean): number {
  let count = 0;
  step.entries.slice(from, from + BLOCK_ENTRIES).forEach((entry, index) => {
    const texts = drawnTexts(entry, step.header !== false || from + index > 0);
    if (entry.kind === "note" && entry.indexedMessage && hidden(entry.id)) texts.pop();
    for (const text of texts) count += matchStarts(text.toLowerCase(), needle).length;
  });
  return count;
}

const UNSEARCHED = ".sr-only, [hidden], textarea, select, details:not([open]) > :not(summary)";

function lowercaseSourceSpans(source: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let start = 0;
  for (const character of source) {
    const end = start + character.length;
    const width = character.toLowerCase().length;
    for (let offset = 0; offset < width; offset++) spans.push({ start, end });
    start = end;
  }
  return spans;
}

const SHOW_ELEMENT_AND_TEXT = 5;
const TEXT_NODE = 3;

function matchStarts(text: string, needle: string): number[] {
  const starts: number[] = [];
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) starts.push(at);
  return starts;
}

export function matchRanges(container: Element, query: string): Range[];
export function matchRanges(container: Element, query: string, undrawn: (gap: HTMLElement) => number): (Range | HTMLElement)[];
export function matchRanges(container: Element, query: string, undrawn?: (gap: HTMLElement) => number): (Range | HTMLElement)[] {
  const needle = query.trim().toLowerCase();
  const ranges: (Range | HTMLElement)[] = [];
  if (!needle) return ranges;
  const walker = container.ownerDocument.createTreeWalker(container, SHOW_ELEMENT_AND_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof HTMLElement) {
      if (node.dataset.logBlock !== undefined && node.firstChild === null) ranges.push(...Array.from({ length: undrawn?.(node) ?? 0 }, () => node));
      continue;
    }
    if (node.nodeType !== TEXT_NODE || node.parentElement?.closest(UNSEARCHED)) continue;
    const source = node.textContent ?? "";
    const text = source.toLowerCase();
    const starts = matchStarts(text, needle);
    if (starts.length === 0) continue;
    const spans = text.length === source.length ? undefined : lowercaseSourceSpans(source);
    for (const at of starts) {
      const end = at + needle.length;
      const range = container.ownerDocument.createRange();
      range.setStart(node, spans === undefined ? at : spans[at].start);
      range.setEnd(node, spans === undefined ? end : spans[end - 1].end);
      ranges.push(range);
    }
  }
  return ranges;
}
