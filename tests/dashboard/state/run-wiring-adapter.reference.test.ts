import assert from 'node:assert/strict';
import { it } from 'vitest';
import type { RunLogSnapshot } from '../../../src/dashboard/state/run-log-adapter.js';
import { projectRunLogs } from '../../../src/dashboard/state/run-wiring-adapter.js';
import { workbookReferenceChoiceId } from '../../../src/dashboard/surfaces/run-detail/logs/workbook-write-model.js';
import { projectDecision, rowActionOption } from '../../../src/backend/runs/decisions/project-decision.js';
import { workbookReferenceLogs } from '../../support/fixtures/workbook-reference-choice.js';
import { RunWorkbookWritesWireSchema, NativeRunEventWireSchema, TimelineEventWireSchema } from '../../../src/models/dashboard/run-detail.js';
import { NodeIdSchema } from '../../../src/rules/identity/ids.js';

function snapshot(state: Parameters<typeof workbookReferenceLogs>[0]): RunLogSnapshot {
  const f = workbookReferenceLogs(state);
  if (f.logs.section !== 'logs') throw new Error('reference logs fixture invalid');
  return { detail: f.detail, logs: f.logs.payload, sections: [f.workbooks], unavailableEvidence: [] };
}
const client = { artifactUrl: (id: string) => `/artifacts/${id}` };

it('routes exact comparison node IDs through one substep and refuses an undeclared ID', () => {
  const original = snapshot('available');
  const nodeId = NodeIdSchema.parse('reference-fields-crm-source');
  const [gateEvent] = original.detail.timeline.events;
  assert.ok(gateEvent?.native);
  const event = TimelineEventWireSchema.parse({
    ...gateEvent,
    native: NativeRunEventWireSchema.parse({ ...gateEvent.native, nodeId, spanPath: `${gateEvent.native.traceId}/${nodeId}#1`,
      order: 30, eventId: '10000000-0000-4000-8000-000000000030' }),
    categoryKey: original.detail.timeline.steps?.find(step => step.key === 'prepare')?.key,
    noteId: '10000000-0000-4000-8000-000000000030',
    label: 'Compare reference fields',
    state: 'done',
  });
  const steps = original.detail.timeline.steps;
  assert.ok(steps);
  const combined = (additionalNodeIds: (typeof nodeId)[]): RunLogSnapshot => ({
    ...original,
    detail: { ...original.detail, timeline: {
      events: [...original.detail.timeline.events, event],
      steps: steps.map(step => step.key !== 'prepare' ? step : {
        ...step,
        members: step.members.map(member => ({ ...member, label: 'Check reference spreadsheets',
          ...(additionalNodeIds.length === 0 ? {} : { additionalNodeIds }) })),
      }),
    } },
  });
  const projected = projectRunLogs(combined([nodeId]), client);
  assert.deepEqual(projected.timeline.find(stage => stage.id === 'prepare')?.substeps?.map(step => step.label), ['Check reference spreadsheets']);
  assert.equal(projected.steps.find(step => step.entries.some(entry => entry.id === event.noteId))?.title, 'Read reference');
  assert.throws(() => projectRunLogs(combined([]), client), /RUN_LOG_TIMELINE_IDENTITY_MISMATCH/u);
  assert.throws(() => projectRunLogs(combined([nodeId, nodeId]), client), /RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH/u);
  const unobserved = NodeIdSchema.parse('reference-fields-unobserved');
  assert.throws(() => projectRunLogs(combined([nodeId, unobserved, unobserved]), client), /RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH/u);
});

for (const state of ['unavailable', 'available', 'resolved'] as const) it(`places ${state} roster choices by retained native order without duplicating the gate`, () => {
  const f = workbookReferenceLogs(state), projected = projectRunLogs(snapshot(state), client);
  const id = workbookReferenceChoiceId(f.choice);
  assert.deepEqual(projected.steps.map(step => step.id), state === 'unavailable'
    ? [id, f.logs.section === 'logs' && f.logs.payload.rows![0].logId, f.logs.section === 'logs' && f.logs.payload.rows![1].logId]
    : [f.logs.section === 'logs' && f.logs.payload.rows![0].logId, id, f.logs.section === 'logs' && f.logs.payload.rows![1].logId]);
  const decision = projected.steps.find(step => step.id === id)!;
  assert.equal(decision.entries.length, 1); assert.equal(decision.entries[0].kind, 'decision');
  if (decision.entries[0].kind !== 'decision') throw new Error('decision missing');
  assert.equal(decision.entries[0].decision.state, state === 'resolved' ? 'recorded' : state === 'unavailable' ? 'failed' : 'review');
  assert.equal(decision.time === '—', state === 'unavailable');
  assert.equal(decision.entries[0].decision.served?.options.length, state === 'available' ? 1 : undefined);
  if (state !== 'unavailable') assert.equal(projected.timeline.find(stage => stage.id === 'roster-reference')?.stepId, id);
});

it('explains a changed roster in Logs with the next step and no control', () => {
  const original = snapshot('unavailable'), section = original.sections[0];
  if (section.section !== 'workbook-writes') throw new Error('fixture missing');
  const [choice] = section.payload.referenceChoices ?? [];
  const payload = RunWorkbookWritesWireSchema.parse({ ...section.payload, referenceChoices: [{ ...choice,
    resolution: { state: 'unavailable', code: 'WORKBOOK_ROSTER_CHANGED', candidates: [] } }] });
  const projected = projectRunLogs({ ...original, sections: [{ ...section, payload }] }, client);
  const entry = projected.steps.find(step => step.id === workbookReferenceChoiceId(choice))?.entries[0];
  assert.ok(entry?.kind === 'decision');
  assert.equal(entry.decision.state, 'failed');
  assert.equal(entry.decision.message, 'A roster changed after this run started, so its row choice cannot be reused. Check the rosters. '
    + 'If Cancel run is offered, cancel only this hire and start a new run to review it again.');
  assert.equal(entry.decision.served, undefined);
});

it('refuses foreign, conflicting, future-attempt and wrong-gate native joins', () => {
  const original = snapshot('available');
  const section = original.sections[0]; if (section.section !== 'workbook-writes') throw new Error('fixture missing');
  const choice = section.payload.referenceChoices![0];
  for (const native of [{ ...choice.native, runId: '00000000-0000-4000-8000-000000000009' },
    { ...choice.native, traceId: 'onb-120001-0002' }, { ...choice.native, spanPath: 'foreign' }, { ...choice.native, attempt: 2 },
    { ...choice.native, order: 20 }, { ...choice.native, eventId: '10000000-0000-4000-8000-000000000020' }]) {
    assert.throws(() => projectRunLogs({ ...original, sections: [{ ...section, payload: { ...section.payload,
      referenceChoices: [{ ...choice, native: NativeRunEventWireSchema.parse(native) }] } }] }, client), /IDENTITY/);
  }
  const noOwner = { ...original, detail: { ...original.detail, timeline: { ...original.detail.timeline, events: [] } } };
  assert.throws(() => projectRunLogs(noOwner, client), /RUN_GATE_IDENTITY_MISMATCH/);
  assert.throws(() => projectRunLogs({ ...original, detail: { ...original.detail, gate: { state: 'absent', reason: 'No gate' } } }, client), /RUN_GATE_IDENTITY_MISMATCH/);
  assert.throws(() => projectRunLogs({ ...original, detail: { ...original.detail, timeline: { ...original.detail.timeline,
    events: original.detail.timeline.events.map(event => ({ ...event, native: NativeRunEventWireSchema.parse({ ...choice.native, nodeId: 'prepare' }), categoryKey: 'prepare' })) } } }, client), /RUN_GATE_IDENTITY_MISMATCH/);
});

it('keeps two batch members distinct and uses each retained selection time while their gate remains open', () => {
  const original = snapshot('available'), section = original.sections[0];
  if (section.section !== 'workbook-writes') throw new Error('fixture missing');
  const choice = section.payload.referenceChoices![0];
  const choices = [11, 12].map((order, index) => ({ ...choice, key: `person-${String(index)}`,
    native: { ...choice.native, order, nodeId: 'choose-roster-row', eventId: `10000000-0000-4000-8000-${String(order).padStart(12, '0')}` },
    resolution: { state: 'resolved', workbookVersion: 3, resolvedAt: `2026-01-01T12:${String(index).padStart(2, '0')}:00.000Z`,
      selected: { sheetId: 'july', rowId: `row-${String(index)}`, label: `Person ${String(index)}`, values: [{ fieldId: 'email', value: `person-${String(index)}@example.test` }] } },
  }));
  const payload = RunWorkbookWritesWireSchema.parse({ ...section.payload, referenceChoices: choices });
  const projected = projectRunLogs({ ...original, sections: [{ ...section, payload }] }, client);
  const steps = payload.referenceChoices!.map(choice => projected.steps.find(step => step.id === workbookReferenceChoiceId(choice))!);
  assert.equal(new Set(steps.map(step => step.id)).size, 2);
  assert.notEqual(steps[0].time, steps[1].time);
  assert.ok(steps.every(step => step.entries[0]?.kind === 'decision' && step.entries[0].decision.state === 'recorded'));
});

it('closes the log with the run-level decision, draws a cancel and an interruption as a line, and leaves a failed member retry to the header', () => {
  const base = snapshot('available');
  const rowActions = [
    { kind: 'command', key: 'resume', label: 'Resume', command: 'resume' },
    { kind: 'command', key: 'cancel', label: 'Cancel run', command: 'cancel' },
  ];
  const withDecision = (decision: ReturnType<typeof projectDecision>): RunLogSnapshot => ({ ...base, detail: { ...base.detail, decision } });
  const paused = projectRunLogs(withDecision(projectDecision('paused', [...rowActionOption('resume', 'resume', rowActions), ...rowActionOption('cancel-run', 'cancel', rowActions)])), client);
  const last = paused.steps.at(-1)!;
  assert.equal(last.id, 'run-decision'); assert.equal(last.entries[0].kind, 'decision');
  if (last.entries[0].kind === 'decision') {
    assert.equal(last.entries[0].decision.state, 'held');
    assert.deepEqual(last.entries[0].decision.served?.options.map(option => option.id), ['resume', 'cancel-run']);
  }
  const cancelling = projectRunLogs(withDecision(projectDecision('cancelling', [])), client).steps.at(-1)!;
  assert.deepEqual(cancelling.entries.map(entry => entry.kind), ['note']);
  const interrupted = projectRunLogs(withDecision(projectDecision('stalled', [])), client);
  const time = paused.steps.at(-2)?.time;
  assert.deepEqual(interrupted.steps.at(-1), { id: 'run-decision', time, title: 'Run interrupted', header: false, interrupted: true,
    entries: [{ kind: 'note', id: 'run-decision', time, message: 'Run interrupted' }] });
  const member = projectRunLogs(withDecision(projectDecision('member-failed', [{ id: 'retry', send: { via: 'action', actionKey: 'retry-child' } }])), client);
  assert.equal(member.steps.some(step => step.id === 'run-decision'), false);
});
