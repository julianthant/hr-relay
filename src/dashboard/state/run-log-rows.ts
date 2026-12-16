import type { FailureDetailWire, LogRowWire, NativeRunEventWire, RunDetailSectionResponse } from "../../models/dashboard/run-detail.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { DashboardClient } from "../client/index.js";
import { formatTimeWithSeconds } from "../lib/date-format.js";
import { logRowsOf } from "../surfaces/run-detail/logs-model.js";
import type { LogEntry, LogField, LogScreenshot, LogStep } from "../surfaces/run-detail/logs/log-feed-model.js";
import { requireNative, RunLogIdentityError, type RunLogSection, type RunLogSnapshot } from "./run-log-identity.js";
import { failureScreenshotReason, noScreenshotLine } from "./run-log-notes.js";

export interface PlacedStep {
  readonly step: LogStep;
  readonly order: number;
  readonly nodeId?: string;
  readonly groupable?: true;
}

type NoteRow = Extract<LogRowWire, { kind: "note" }>;
type ObservedRow = Extract<LogRowWire, { kind: "observed" }>;
type NoteEntry = Extract<LogEntry, { kind: "note" }>;
type ScreenshotNote = NonNullable<NoteRow["note"]["screenshot"]>;
type CaptureArtifact = RunLogSection<"captures">["payload"]["artifacts"][number];
interface RowContext {
  readonly snapshot: RunLogSnapshot;
  readonly client: Pick<DashboardClient, "artifactUrl">;
  readonly observedCauses: Set<string>;
}

const CAPTURE_BOUNDARY_LABEL = { "before-submit": "Before submit", "after-submit": "After submit" } as const;

function captureMatches(capture: CaptureArtifact, association: ScreenshotNote, native: NativeRunEventWire) {
  const { artifact } = capture;
  if (artifact.artifactId !== association.artifactId || artifact.mediaKind !== "image") return [];
  return capture.origins.flatMap(origin => {
    const { browserCapture, capturedAt } = origin;
    if (origin.bundleId !== association.bundleId || browserCapture === undefined
      || browserCapture.nodeId !== native.nodeId || browserCapture.attempt !== native.attempt
      || browserCapture.sessionId !== association.sessionId || capturedAt === undefined) return [];
    return [{ artifact, boundary: browserCapture.boundary, capturedAt }];
  });
}

function captureScreenshot(logId: string, { artifact, boundary, capturedAt }: ReturnType<typeof captureMatches>[number], client: RowContext["client"]): LogScreenshot {
  const label = boundary === "before-submit" || boundary === "after-submit" ? CAPTURE_BOUNDARY_LABEL[boundary] : undefined;
  return { logId, src: client.artifactUrl(artifact.artifactId), alt: label ?? "Browser capture", time: formatTimeWithSeconds(capturedAt),
    ...(label === undefined ? {} : { label }), ...(boundary === undefined ? {} : { boundary }), width: artifact.width, height: artifact.height, kind: boundary === "before-submit" ? "form" : "browser" };
}

function rowScreenshots(row: LogRowWire, { snapshot, client }: RowContext): readonly LogScreenshot[] {
  const association = row.kind === "note" ? row.note.screenshot : undefined;
  if (association === undefined) return [];
  const native = requireNative(row.native);
  const { detail, sections } = snapshot;
  const captures = sections.find(section => section.section === "captures");
  if (captures === undefined && detail.captures?.state === "error" && detail.captures.code === "DIAGNOSTIC_BUNDLE_BYTES_MISSING") return [];
  if (captures?.section !== "captures" || captures.payload.runId !== native.runId) throw new RunLogIdentityError("RUN_LOG_SCREENSHOT_IDENTITY_MISMATCH");
  const matches = captures.payload.artifacts.flatMap(capture => captureMatches(capture, association, native));
  if (matches.length !== 1) throw new RunLogIdentityError("RUN_LOG_SCREENSHOT_IDENTITY_MISMATCH");
  return [captureScreenshot(row.logId, matches[0], client)];
}

function observedFields(row: ObservedRow, time: string, observedCauses: Set<string>): readonly LogField[] {
  return (row.displayFields ?? []).flatMap((field, index): LogField[] => {
    const id = `${row.logId}:${index}`;
    if ("unread" in field) return [{ id, time, kind: "read", label: field.label, value: "Couldn't read", unread: true }];
    if (field.causal !== undefined) {
      const key = canonicalJsonStringify([field.direction, field.causal]);
      if (observedCauses.has(key)) return [];
      observedCauses.add(key);
    }
    return [{ id, time, kind: field.direction === "read" ? "read" : "fill", label: field.label, value: field.value }];
  });
}

function screenshotEntry(row: LogRowWire, time: string, screenshots: readonly LogScreenshot[]): LogEntry[] {
  return screenshots.length === 0 ? [] : [{ kind: "decision", id: `${row.logId}:captures`, time, decision: { title: "Screenshot", state: "recorded", screenshots } }];
}

function noteText({ note }: NoteRow, key: string): string | undefined {
  const value = note.fields?.find(field => field.key === key && field.kind === "text")?.value;
  return typeof value === "string" ? value : undefined;
}

function failuresAt(sections: readonly RunDetailSectionResponse[], native: NativeRunEventWire): readonly FailureDetailWire[] {
  return sections.flatMap(section => section.section === "failure" && section.payload.state === "available"
    && section.payload.value.nodeId === native.nodeId && section.payload.value.attempt === native.attempt ? [section.payload.value] : []);
}

function captureFailedEntry(entry: NoteEntry, row: NoteRow, snapshot: RunLogSnapshot): NoteEntry | undefined {
  const failures = failuresAt(snapshot.sections, requireNative(row.native));
  const boundary = noteText(row, "boundary");
  if (boundary === "before-submit") return { ...entry, tone: "danger", captureFailure: "pre-submit-failed" };
  if (boundary === "after-submit") {
    const proved = failures.some(failure => failure.writeState === "committed" || failure.writeState === "verified");
    return { ...entry, tone: "danger", captureFailure: proved ? "post-submit-proved" : "post-submit-unknown" };
  }
  if (failures.some(failure => failureScreenshotReason(failure) !== undefined)) return undefined;
  const reason = noteText(row, "reason"), captureFailure = noteText(row, "captureFailure");
  return reason === undefined ? entry : { ...entry, message: noScreenshotLine(reason, captureFailure === reason ? undefined : captureFailure) };
}

function plainNoteEntry(row: NoteRow, time: string, screenshots: readonly LogScreenshot[]): NoteEntry | undefined {
  const { note, logId: id } = row;
  if (note.screenshot !== undefined) return screenshots.length === 0 ? { kind: "note", id, time, message: "Screenshot unavailable." } : undefined;
  if (note.operatorAction !== undefined) return note.operatorAction.kind === "screenshot" ? { kind: "note", id, time, message: "No screenshot: it could not be saved." } : undefined;
  if (note.level === "info" && note.fields !== undefined) return undefined;
  return { kind: "note", id, time, message: note.message, ...(note.level === "error" ? { tone: "danger" } : {}) };
}

function noteEntries(row: NoteRow, time: string, screenshots: readonly LogScreenshot[], snapshot: RunLogSnapshot): LogEntry[] {
  const { note } = row;
  const plain = plainNoteEntry(row, time, screenshots);
  const captureFailed = note.fields?.some(field => field.key === "code" && field.kind === "text" && field.value === "BROWSER_SCREENSHOT_CAPTURE_FAILED") === true;
  const entry = plain !== undefined && captureFailed ? captureFailedEntry(plain, row, snapshot) : plain;
  const indexed = note.operatorAction === undefined && note.screenshot === undefined && entry?.message === note.message;
  return [...(entry === undefined ? [] : [indexed ? { ...entry, indexedMessage: true as const } : entry]), ...screenshotEntry(row, time, screenshots)];
}

function rowEntries(row: LogRowWire, time: string, context: RowContext): LogEntry[] {
  const screenshots = rowScreenshots(row, context);
  if (row.kind === "note") return noteEntries(row, time, screenshots, context.snapshot);
  if (row.kind === "transaction-fenced") return [{ kind: "note", id: row.logId, time, message: "Write fenced; submission is not confirmed." }];
  const fields = observedFields(row, time, context.observedCauses);
  return fields.length > 0 ? [{ kind: "fields", id: row.logId, fields, screenshots }] : [];
}

function rowHeading(row: LogRowWire): Pick<LogStep, "title" | "system"> {
  const system = row.kind === "note" ? row.note.operatorAction?.system : row.producer.system;
  const title = row.kind !== "note" ? row.producer.step : row.note.screenshot === undefined ? "Run note" : "Screenshot";
  return { title, ...(system === undefined ? {} : { system }) };
}

export function rowSteps(snapshot: RunLogSnapshot, client: Pick<DashboardClient, "artifactUrl">): PlacedStep[] {
  const context: RowContext = { snapshot, client, observedCauses: new Set() };
  return logRowsOf(snapshot.logs, "projection").flatMap((row): PlacedStep[] => {
    const native = requireNative(row.native);
    const time = formatTimeWithSeconds(row.kind === "note" ? row.note.at : row.at);
    const entries = rowEntries(row, time, context);
    if (entries.length === 0) return [];
    return [{ step: { id: row.logId, time, ...rowHeading(row), entries }, order: native.order, nodeId: native.nodeId,
      ...(row.kind === "transaction-fenced" ? {} : { groupable: true }) }];
  });
}
