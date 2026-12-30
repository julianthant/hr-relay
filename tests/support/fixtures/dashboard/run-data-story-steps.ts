import type { LogScreenshot, LogStep } from "../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { captureImage } from "./run-panel-story-fixtures.js";

const TIME = "09:10:00";

export const DATA_STEPS: readonly LogStep[] = [
  { id: "person", title: "Search for person", system: "UCPath", time: TIME, entries: [{ kind: "fields", id: "person", fields: [
    { id: "name", time: TIME, kind: "read", label: "Name", value: "Alex Morgan" },
    { id: "department", time: TIME, kind: "read", label: "Department", value: "Housing Dining Hospitality" },
  ] }] },
  { id: "termination", title: "Enter the termination", system: "UCPath", time: TIME, entries: [{ kind: "fields", id: "termination", fields: [
    { id: "date", time: TIME, kind: "fill", label: "Effective date", value: "12/04/2026", mark: "Entered by operator" },
    { id: "reason", time: TIME, kind: "read", label: "Reason", value: "Could not read", unread: true },
  ] }] },
];

const shot = (label: string, time: string, extra: Partial<LogScreenshot> = {}): LogScreenshot => ({ src: captureImage(850, 300, `${label} ${time}`), alt: `${label} for Alex Morgan`,
  time, system: "UCPath", width: 850, height: 300, kind: "browser", ...extra });
const captured = (id: string, screenshots: readonly LogScreenshot[]): LogStep["entries"][number] => (
  { kind: "decision", id, time: TIME, decision: { title: "Screenshot", state: "recorded", screenshots } });

export const CAPTURED_STEPS: readonly LogStep[] = [
  ...DATA_STEPS.map((step, index) => ({ ...step, entries: [...step.entries, captured(`${step.id}-capture`, [shot(step.title, `09:1${index}:01`)])] })),
  { id: "save", title: "Save the termination", system: "UCPath", time: TIME, entries: [
    captured("before", [shot("Termination form", "09:12:01", { kind: "form", label: "Before submit", boundary: "before-submit" })]),
    captured("after", [shot("Saved termination", "09:12:09", { label: "After submit", boundary: "after-submit" })]),
  ] },
];

export const MANY_CAPTURED_STEPS: readonly LogStep[] = Array.from({ length: 24 }, (_, index) => {
  const minute = String(index + 10);
  return { id: `page-${minute}`, title: `Read page ${minute}`, system: "UCPath", time: TIME, entries: [captured(`page-${minute}`, [shot("Page", `09:${minute}:01`)])] };
});
