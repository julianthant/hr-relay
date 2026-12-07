import { AssistantTransportRequestSchema, type ServedAssistantFixture } from "../../../../support/helpers/backend/served-assistant.js";
import { openReadOnlyDatabase } from "../../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { z } from "zod";
import { DESCRIPTORS } from "../../../../../src/backend/app/registries/workflow-registry.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { deriveTraceId } from "../../../../../src/rules/identity/identifiers.js";

const FAILURE_REPORT_TOOL_TOKENS = 152;
const WATCH_TOOL_TOKENS = 160;

export function measureWithoutNavigation(body: string, request: z.infer<typeof AssistantTransportRequestSchema>): number {
  const tools = request.tools.flatMap(namespace => namespace.tools);
  const navigation = tools.find(tool => tool.name === "navigate");
  assert.ok(navigation, "the composed assistant offers navigation");
  const navigationBytes = Buffer.byteLength(`,${JSON.stringify(navigation)}`);
  assert.ok(Math.ceil(navigationBytes / 4) <= 580, "navigation tool definition budget");
  const failureReport = tools.find(tool => tool.name === "report_failure_patterns");
  assert.ok(failureReport, "the composed assistant offers failure reports");
  assert.ok(Math.ceil(Buffer.byteLength(`,${JSON.stringify(failureReport)}`) / 4) <= FAILURE_REPORT_TOOL_TOKENS, "failure report tool definition budget");
  const watcher = tools.find(tool => tool.name === "change_run_watch");
  assert.ok(watcher, "the composed assistant offers run watches");
  const watcherBytes = Buffer.byteLength(`,${JSON.stringify(watcher)}`);
  assert.ok(Math.ceil(watcherBytes / 4) <= WATCH_TOOL_TOKENS, "watch tool definition budget");
  return Math.ceil((Buffer.byteLength(body) - navigationBytes) / 4);
}

export function assertEditBudget(measured: readonly number[], expectedRequests: number, scenario: Readonly<{ name: string; largestRequest: number; total: number }>) {
  assert.equal(measured.length, expectedRequests, scenario.name);
  const peak = Math.max(...measured), total = measured.reduce((sum, count) => sum + count, 0);
  const toolAllowance = FAILURE_REPORT_TOOL_TOKENS + WATCH_TOOL_TOKENS;
  const peakLimit = scenario.largestRequest + toolAllowance, totalLimit = scenario.total + expectedRequests * toolAllowance;
  console.info(`assistant-edit-budget | ${scenario.name} | ${String(expectedRequests)} | ${String(peak)} / ${String(total)} | ${String(scenario.largestRequest)} / ${String(scenario.total)} | ${String(peakLimit)} / ${String(totalLimit)}`);
  assert.ok(peak <= peakLimit, scenario.name);
  assert.ok(total <= totalLimit, scenario.name);
}

export function readFixtureAuthority<T>(context: ServedAssistantFixture["context"], read: (database: ReturnType<typeof openReadOnlyDatabase>) => T): T {
  const path = join(context.admission.stateRoot, "state.db");
  context.admission.checks.assertReadOnlyAuthorityDatabase(path);
  using database = openReadOnlyDatabase(path, 250);
  database.exec("BEGIN");
  return read(database);
}

export function seedAssistantReadRun({ context, clock }: Pick<ServedAssistantFixture, 'context' | 'clock'>) {
  const active = context.database.authority.runtimeConfig.get(); assert.ok(active);
  const candidate = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
  const now = clock.now().toISOString(), title = 'Private selected run evidence';
  const run = RunRecordSchema.parse({ ...candidate, createdAt: now, updatedAt: now, envelope: { ...candidate.envelope,
    traceId: deriveTraceId('pl', candidate.envelope.runId, clock), enqueuedAt: now,
    configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint } });
  const descriptor = DESCRIPTORS.find(value => value.id === run.envelope.workflow);
  const node = descriptor?.timeline?.flatMap(step => step.nodes).find(node => node.id === 'searching'); assert.ok(node);
  context.database.withAuthorityTransaction(repositories => {
    assert.equal(repositories.runs.enqueue(run).state, 'inserted');
    const writer = createTimelineEmitter({ repository: repositories.timelineEvents, clock });
    writer.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title }));
    for (let index = 0; index < 12; index++) {
      const base = { workflow: run.envelope.workflow, runId: run.envelope.runId, attempt: run.envelope.attempt,
        traceId: run.envelope.traceId, ts: now, kind: 'task' as const, spanPath: `${run.envelope.traceId}/${node.id}#1.${index + 1}` };
      writer.emit({ ...base, t: 'span.started', parentSpanPath: run.envelope.traceId, name: 'Private recorded task evidence '.repeat(4) + String(index + 1) });
      writer.emit({ ...base, t: 'span.ended', outcome: 'done' });
    }
  });
  return { run, title, subjectRef: `run_${run.envelope.runId}_${run.version}` };
}
