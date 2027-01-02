import { fieldValueParts } from "../../shared/steps/field-row-model.js";
import type { LogDecision } from "./log-decision-model.js";
import type { LogEntry, LogScreenshot, LogStep } from "./log-feed-model.js";
import { captureKindLabel, FULL_FORM_HINT, submitPresentation, type CaptureNames } from "./log-screenshots-model.js";

export const BLOCK_ENTRIES = 20;
const LINE_HEIGHT = 41;
const LINE_GAP = 12;
const CAPTURE_ROW_HEIGHT = 232;

export const onlyScreenshots = (decision: LogDecision): boolean => decision.title === "Screenshot" && decision.state === "recorded" && decision.screenshots !== undefined;

export const alwaysDrawn = (entries: readonly LogEntry[]): boolean => entries.some(entry => entry.kind === "decision"
  ? !onlyScreenshots(entry.decision) : entry.kind === "note" && entry.captureFailure !== undefined);

export const screenshotsOf = (entry: LogEntry) => entry.kind === "decision" ? entry.decision.screenshots : entry.kind === "note" ? undefined : entry.screenshots;

const opensScreenshot = (entry: LogEntry): boolean => Boolean(screenshotsOf(entry)?.length) && (entry.kind !== "decision" || onlyScreenshots(entry.decision));

export function screenshotBlocks(steps: readonly LogStep[]): readonly number[] {
  const opens = steps.flatMap(({ entries }) => Array.from({ length: Math.ceil(entries.length / BLOCK_ENTRIES) }, (_, block) =>
    entries.slice(block * BLOCK_ENTRIES, (block + 1) * BLOCK_ENTRIES).some(opensScreenshot)));
  return opens.flatMap((holds, block) => holds ? [block] : []);
}

function entryHeight(entry: LogEntry): number {
  const screenshots = screenshotsOf(entry);
  const lines = entry.kind === "fields" ? entry.fields.length + [entry.title, entry.result].filter(line => line !== undefined).length : 1;
  return lines * LINE_HEIGHT + Math.ceil((screenshots?.length ?? 0) / 2) * CAPTURE_ROW_HEIGHT;
}

export const gapHeight = (entries: readonly LogEntry[]): number => entries.reduce((height, entry) => height + entryHeight(entry), -LINE_GAP);

function screenshotTexts(screenshots: readonly LogScreenshot[] | undefined, names: CaptureNames): string[] {
  if (!screenshots?.length) return [];
  const captions = names.get(screenshots);
  if (!captions) throw new Error("log-screenshot-names-missing");
  const submit = submitPresentation(screenshots) !== undefined;
  return screenshots.flatMap(({ system = "Capture", kind, time }, index) => [...(submit ? [] : [system, captureKindLabel(kind)]),
    ...(kind === "form" ? [FULL_FORM_HINT] : []), captions[index].caption, ...(submit ? [time] : [])]);
}

function drawnTexts(entry: LogEntry, timed: boolean, names: CaptureNames): string[] {
  switch (entry.kind) {
    case "note": return timed ? [entry.time, entry.message] : [entry.message];
    case "click": return [entry.label, ...screenshotTexts(entry.screenshots, names)];
    case "decision": return screenshotTexts(entry.decision.screenshots, names);
    case "fields": return [entry.title ?? "", ...entry.fields.flatMap(field => [field.label, ...fieldValueParts(field.value), field.mark ?? ""]),
      ...(entry.result ? ["Read result", entry.result] : []), ...screenshotTexts(entry.screenshots, names)];
  }
}

export function undrawnMatches(step: LogStep, from: number, needle: string,
  { hidden, names }: { hidden: (noteId: string) => boolean; names: CaptureNames }): number {
  let count = 0;
  step.entries.slice(from, from + BLOCK_ENTRIES).forEach((entry, index) => {
    const texts = drawnTexts(entry, step.header !== false || from + index > 0, names);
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

function textRanges(node: Node, needle: string): Range[] {
  const source = node.textContent ?? "";
  const text = source.toLowerCase();
  const starts = matchStarts(text, needle);
  if (starts.length === 0) return [];
  const spans = text.length === source.length ? undefined : lowercaseSourceSpans(source);
  return starts.map(at => {
    const end = at + needle.length;
    const range = new Range();
    range.setStart(node, spans === undefined ? at : spans[at].start);
    range.setEnd(node, spans === undefined ? end : spans[end - 1].end);
    return range;
  });
}

const isBlock = (node: Node): node is HTMLElement => node instanceof HTMLElement && node.dataset.logBlock !== undefined;

export function matchRanges<Undrawn = never>(container: Element, query: string, blockMatches: (block: HTMLElement) => readonly Undrawn[] = () => []): (Range | Undrawn)[] {
  const needle = query.trim().toLowerCase();
  const ranges: (Range | Undrawn)[] = [];
  if (!needle) return ranges;
  const walker = container.ownerDocument.createTreeWalker(container, SHOW_ELEMENT_AND_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (isBlock(node)) ranges.push(...blockMatches(node));
    else if (node.nodeType === TEXT_NODE && !node.parentElement?.closest(UNSEARCHED)) ranges.push(...textRanges(node, needle));
  }
  return ranges;
}
