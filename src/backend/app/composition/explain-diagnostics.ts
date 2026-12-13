import { captureSelectedProfileStorage } from "../../profiles/profile-runtime.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../../storage/source-closure.js";
import type { z } from "zod";
import { TimelinePageRequestSchema, TimelineEventRecordSchema, debugEventLevel, type TimelineAppend } from "../../../models/events/timeline.js";
import { readLocalDebugLog } from "../../storage/events/local-debug-log.js";
import { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { parseDiagnosticPageCount } from "../../storage/sqlite/authority-connection.js";
import { type RuntimeAdmission } from "../../storage/admission/admission.js";
import { debugRecordForOperator } from "../../runs/explain/explain-run.js";

function diagnosticKey(flag: string) {
  return flag === "--run" ? "runId" : flag === "--after" ? "after" : flag === "--through" ? "through"
    : flag === "--limit" ? "limit" : flag === "--pages" ? "pages" : undefined;
}

export function parseDiagnosticArgs(args: readonly string[]) {
  const values: Record<string, unknown> = {};
  const switches = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--json" || flag === "--boot") {
      if (switches.has(flag)) throw new Error("diagnostic-arguments-invalid");
      switches.add(flag);
      continue;
    }
    const key = diagnosticKey(flag);
    const value = args[++index];
    if (key === undefined || value === undefined || key in values || key !== "runId" && !/^\d+$/u.test(value)) throw new Error("diagnostic-arguments-invalid");
    values[key] = key === "runId" ? value : Number(value);
  }
  const boot = switches.has("--boot"), json = switches.has("--json");
  if (boot && Object.keys(values).length > 0) throw new Error("diagnostic-boot-does-not-have-timeline-cursors");
  const { pages = 1, ...page } = values;
  const request = TimelinePageRequestSchema.parse(page);
  return { json, boot, request, pages: parseDiagnosticPageCount(pages, request.limit) };
}

function debugRecordView<T extends Pick<TimelineAppend, "payload">>(record: T) {
  const safe = debugRecordForOperator(record);
  return safe.payload.kind === "debug" ? { ...safe,
    payload: { ...safe.payload, event: { ...safe.payload.event, level: debugEventLevel(safe.payload.event) } } } : safe;
}

function renderDebugRecords(records: readonly z.infer<typeof TimelineEventRecordSchema>[]) {
  return records.map(record => `${String(record.cursor)} ${record.occurredAt} ${record.scope.kind} ${JSON.stringify(record.payload)}`).join("\n");
}

export function explainDiagnostics(admission: RuntimeAdmission, args: readonly string[]) {
  const options = parseDiagnosticArgs(args);
  if (options.boot) {
    admission.checks.assertExclusive();
    const stored = readLocalDebugLog(admission.stateRoot);
    const report = stored.state === "present" ? { ...stored, records: stored.records.map(debugRecordView) } : stored;
    return options.json ? JSON.stringify(report, null, 2) : report.state === "absent" ? `boot diagnostics: absent (${report.reason})`
      : report.records.map(record => `${record.occurredAt} ${JSON.stringify(record.payload)}`).join("\n");
  }
  const selected = captureSelectedProfileStorage(admission);
  const person = admission.profiles.admitProfile(selected.profileId);
  let stored: ReturnType<typeof AuthorityDatabase.stopped.inspectTimelinePageReadOnly>;
  try {
    selected.assertCurrent();
    person.assertProfileRuntime();
    stored = AuthorityDatabase.stopped.inspectTimelinePageReadOnly(person, selected.authorityPath, options.request, options.pages);
    selected.assertCurrent();
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      admission.retainSourceClosure(error); person.retainSourceClosure(error);
      retainUnprovedSourceOwners(error, { admission: person });
    } else person.release();
    throw error;
  }
  person.release();
  const page = { ...stored, records: stored.records.map(debugRecordView) };
  return options.json ? JSON.stringify(page, null, 2) : `${renderDebugRecords(page.records)}${page.failureCauses.map(
    entry => `\nfailure ${entry.failureId} causes: ${[...entry.codes, ...entry.classes].join(", ")
    || "(none)"}`).join("")}\nnextCursor=${String(page.nextCursor)} through=${String(page.through)} highWaterMark=${String(page.highWaterMark)} hasMore=${String(page.hasMore)}`;
}
