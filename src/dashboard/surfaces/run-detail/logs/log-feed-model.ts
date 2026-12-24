import type { LogDecision } from "./log-decision-model.js";

export type LogField = Readonly<{
  id: string;
  time: string;
  kind: "read" | "fill" | "compute";
  label: string;
  value: string;
  mark?: string;
  unread?: true;
}>;

export type LogScreenshot = Readonly<{
  logId?: string;
  boundary?: "step" | "before-submit" | "after-submit";
  src: string;
  alt: string;
  time: string;
  width: number;
  height: number;
  label?: string;
  kind?: "fields" | "form" | "browser" | "person";
  system?: string;
}>;

export type LogDecisionCommand = Readonly<{ state: "pending" | "refused" | "settled"; feedback?: string }>;

export type UnconfirmedAnswer = Readonly<{ replay?: () => void; replaying?: boolean }>;

export type LogEntry = Readonly<{
  kind: "fields";
  id: string;
  title?: string;
  fields: readonly LogField[];
  result?: string;
  screenshots?: readonly LogScreenshot[];
}> | Readonly<{
  kind: "click";
  id: string;
  time: string;
  label: string;
  screenshots?: readonly LogScreenshot[];
}> | Readonly<{
  kind: "note";
  id: string;
  time: string;
  message: string;
  indexedMessage?: true;
  captureFailure?: "pre-submit-failed" | "post-submit-unknown" | "post-submit-proved";
  tone?: "info" | "danger" | "positive";
  state?: "done" | "active" | "failed";
  announce?: boolean;
}> | Readonly<{
  kind: "decision";
  id: string;
  time: string;
  decision: LogDecision;
  disabled?: true;
  command?: LogDecisionCommand;
}>;

export type LogStep = Readonly<{
  id: string;
  time: string;
  title: string;
  system?: string;
  header?: boolean;
  entries: readonly LogEntry[];
}>;

export function visualLogSteps(steps: readonly LogStep[]): readonly LogStep[] {
  return steps.flatMap(step => {
    const entries = step.entries.flatMap<LogEntry>(entry => {
      if (entry.kind !== "fields") return [entry];
      const fields = entry.fields.filter(field => field.kind !== "compute");
      return fields.length ? [{ ...entry, fields }] : [];
    });
    return entries.length || step.entries.length === 0 ? [{ ...step, entries }] : [];
  });
}

export type KeptLog = { entries: ReadonlyMap<string, readonly [content: string, entry: LogEntry]>; steps: ReadonlyMap<string, LogStep> };

function sameStep(left: LogStep, right: LogStep): boolean {
  return left.time === right.time && left.title === right.title && left.system === right.system && left.header === right.header
    && left.entries.length === right.entries.length && left.entries.every((entry, index) => entry === right.entries[index]);
}

export function keepUnchanged(steps: readonly LogStep[], kept: KeptLog): readonly LogStep[] {
  const entries = new Map<string, readonly [content: string, entry: LogEntry]>();
  const next = steps.map(step => {
    const drawn = { ...step, entries: step.entries.map(entry => {
      const content = JSON.stringify(entry), held = kept.entries.get(entry.id);
      const same = held?.[0] === content ? held[1] : entry;
      entries.set(entry.id, [content, same]);
      return same;
    }) };
    const before = kept.steps.get(step.id);
    return before !== undefined && sameStep(before, drawn) ? before : drawn;
  });
  kept.entries = entries;
  kept.steps = new Map(next.map(step => [step.id, step]));
  return next;
}

export function openingStep(steps: readonly LogStep[]): string | undefined {
  const last = (waits: (decision: LogDecision) => unknown) => steps.findLast(step =>
    step.entries.some(entry => entry.kind === "decision" && !entry.decision.answered && waits(entry.decision)))?.id;
  return last(decision => decision.served?.options.length) ?? last(decision => decision.state === "failed" && decision.screenshots?.length);
}

export function logEntryText(entry: LogEntry): string {
  switch (entry.kind) {
    case "fields": return [entry.title, ...entry.fields.map(field => `${field.time} ${field.label} ${field.value}${field.mark === undefined ? "" : ` ${field.mark}`}`), entry.result].filter(Boolean).join(" ");
    case "click": return `${entry.time} ${entry.label}`;
    case "note": return `${entry.time} ${entry.message}`;
    case "decision": return [entry.time, entry.decision.title, entry.decision.message, entry.decision.attemptedAction, entry.decision.lastCompleted, entry.decision.field?.label, entry.decision.field?.value, entry.decision.caution, entry.decision.unavailableCapture, entry.decision.footer, ...(entry.decision.comparison ?? []).map(row => `${row.label} ${row.expected} ${row.observed}`)].filter(Boolean).join(" ");
  }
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

const SHOW_TEXT = 4;

export function matchRanges(container: Element, query: string): Range[] {
  const needle = query.trim().toLowerCase();
  const ranges: Range[] = [];
  if (!needle) return ranges;
  const walker = container.ownerDocument.createTreeWalker(container, SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.parentElement?.closest(UNSEARCHED)) continue;
    const source = node.textContent ?? "";
    const text = source.toLowerCase();
    let at = text.indexOf(needle);
    if (at < 0) continue;
    const spans = text.length === source.length ? undefined : lowercaseSourceSpans(source);
    for (; at >= 0; at = text.indexOf(needle, at + needle.length)) {
      const end = at + needle.length;
      const range = container.ownerDocument.createRange();
      range.setStart(node, spans === undefined ? at : spans[at].start);
      range.setEnd(node, spans === undefined ? end : spans[end - 1].end);
      ranges.push(range);
    }
  }
  return ranges;
}

export function logPlainText(steps: readonly LogStep[]): string {
  return steps.map(step => `${step.time} ${step.title}${step.system ? ` · ${step.system}` : ""}\n${step.entries.map(entry => {
    if (entry.kind !== "fields") return logEntryText(entry);
    return [entry.title, ...entry.fields.map(field => `${field.time} ${field.label}: ${field.value}${field.mark === undefined ? "" : ` · ${field.mark}`}`), entry.result ? `Result: ${entry.result}` : undefined].filter(Boolean).join("\n");
  }).join("\n")}`).join("\n\n");
}

export function withoutRepeatedFacts(steps: readonly LogStep[]): readonly LogStep[] {
  const shown = new Set<string>();
  return steps.map(step => {
    let lastNote: string | undefined;
    const entries = step.entries.flatMap<LogEntry>(entry => {
      if (entry.kind === "note") {
        const key = `${entry.message}\u0000${entry.state ?? ""}`;
        if (key === lastNote) return [];
        lastNote = key;
        return [entry];
      }
      lastNote = undefined;
      if (entry.kind !== "fields") return [entry];
      const fields = entry.fields.filter(field => {
        if (field.kind !== "read" || field.unread === true) return true;
        const key = `${field.label}\u0000${field.value}`;
        if (shown.has(key)) return false;
        shown.add(key);
        return true;
      });
      return fields.length > 0 || (entry.screenshots?.length ?? 0) > 0 ? [{ ...entry, fields }] : [];
    });
    return { ...step, entries };
  });
}
