// @vitest-environment jsdom
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, it } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { queueItemKey } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { createEmergencyContactRetryWorld } from "../../../support/helpers/backend/emergency-contact-retry-world.js";
import { answerParkedSave } from "../../../support/helpers/backend/parked-save-answer.js";
import { editOpenStore, editStoredProof, shiftAuditedVersion } from "../../../support/helpers/backend/stored-proof-edit.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";
import { buttonsIn } from "../../../support/helpers/dashboard/run-journey-world.js";
import { emergencyContactModule } from "../../../support/helpers/registered-workflows.js";

const screen = createDashboardAppMount();
const world = createEmergencyContactRetryWorld();
beforeAll(() => world.prepareStartProfile());
afterEach(screen.dispose);
afterEach(world.cleanup);
afterAll(world.releaseTemplates);

async function showFiling(f: Awaited<ReturnType<typeof world.startWithSteps>>, runId: string) {
  const { database, clock, resolve } = f;
  const projection = createOperatorProjection({ database, reader: f.canonical.lifecycle, stateRoot: f.admission.stateRoot, clock,
    appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(database.authority), descriptors: { resolve } });
  projection.rebuildFromTimeline();
  const day = searchPartitionDay(new Date(f.parentRun.envelope.enqueuedAt));
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json(projection.buildDashboardDayWire(day)) });
  const { queueSurfaces } = await client.dashboardDay(day);
  const parent = queueSurfaces.find(row => row.runId === f.parentRun.envelope.runId);
  assert.ok(parent?.surfaceKind === "operation");
  const member = parent.recordMembers?.members.find(row => row.kind === "record" && row.filing?.current.runId === runId);
  assert.ok(member?.kind === "record");
  let selected: string | undefined;
  await screen.mountSurface(client, createElement(QueuePanel, {
    surfaces: queueSurfaces, panel: { panelLabel: "Emergency Contact" }, workflowLabelOf: () => "Emergency Contact",
    state: { nowIso: clock.now().toISOString(), openWells: new Set([queueItemKey(parent)]) },
    actionsOf: row => row.actions, handlers: { onSelect: () => undefined, onOpenMember: row => { selected = row.target.runId; } },
  }));
  const row = document.querySelector<HTMLElement>(`[data-queue-record-id="${member.record.recordId}"]`);
  assert.ok(row);
  const card = row.closest<HTMLElement>(`[data-demo-row-id="${parent.runId}"]`);
  assert.ok(card);
  const heading = card.querySelector(".queue-row-lines");
  assert.ok(heading);
  const word = row.querySelector(row === card ? "[data-queue-text] > span" : "[data-queue-member-word]")?.textContent;
  return { row, card, heading, parent, member, word, selected: () => selected, child: projection.queueSurface(runId) };
}

it.each([
  [1, "missing"], [2, "missing"], [1, "wrong version"], [2, "wrong version"],
  [1, "damaged audit"], [2, "damaged audit"],
] as const)("shows damage under Needs you without Cancel or Retry for %i contacts and a %s answer link", async (count, damage) => {
  const f = await world.startWithSteps({ selectedStepKeys: emergencyContactModule.descriptor.timeline.map(step => step.key) }, { singleContact: count === 1 });
  f.filing.next.page.lostClick = true;
  await f.canonical.execute(f.parentRun, new AbortController().signal);
  const { database, clock } = f;
  const parked = database.authority.runs.listByWorkflow("onbase").find(run => run.lifecycle.state === "parked-write");
  assert.ok(parked?.lifecycle.state === "parked-write");
  assert.equal(f.filing.imports(), 1);
  assert.equal(f.filing.saved().length, 1);
  const { runId } = parked.envelope;
  const { writeIntentId } = parked.lifecycle;
  assert.equal(answerParkedSave({ database, clock, kernel: f.canonical.kernel }, runId, "fail-read-back").state, "applied");
  const intact = await showFiling(f, runId);
  assert.equal(f.parentRun.envelope.shape, "single");
  assert.equal(intact.word, "Waiting");
  assert.equal(intact.parent.recordMembers?.members.length, count);
  assert.ok(intact.parent.actions.some(action => action.key === "cancel"));
  assert.ok(buttonsIn(intact.heading).some(button => button.getAttribute("aria-label") === "Cancel run"));
  const cancel = { ...f.runCommand("retry", f.current()), type: "cancel" as const };
  await screen.dispose();
  if (damage === "damaged audit") {
    const intent = database.authority.writeIntents.get(writeIntentId);
    assert.ok(intent?.status === "parked" && intent.recheck !== undefined);
    const { commandId } = intent.recheck;
    editOpenStore(DatabaseSync, { database, profile: { path: f.path } }, raw => shiftAuditedVersion(raw, commandId, -1));
  } else {
    using raw = new DatabaseSync(f.path);
    if (damage === "missing") {
      editStoredProof(raw, undefined, "UPDATE write_intents SET payload_json=json_remove(payload_json,'$.recheck') WHERE id=?", [writeIntentId]);
    } else {
      editStoredProof(raw, undefined,
        "UPDATE write_intents SET payload_json=json_set(payload_json,'$.recheck.expectedRunVersion',json_extract(payload_json,'$.recheck.expectedRunVersion')+1) WHERE id=?",
        [writeIntentId]);
    }
  }
  const { row, card, heading, parent, member, word, selected, child } = await showFiling(f, runId);
  assert.ok(child);
  assert.equal(child.cardLine, "Mark as failed record is damaged");
  assert.equal(word, child.cardLine);
  assert.equal(member.filing?.current.status, "blocked");
  assert.deepEqual(parent.actions, intact.parent.actions.filter(action => action.key !== "cancel"));
  assert.equal(buttonsIn(heading).some(button => /Cancel|Retry/u.test(button.getAttribute("aria-label") ?? button.textContent)), false);
  if (count === 1) {
    assert.ok(row === card);
    const open = card.querySelector("[data-queue-open]");
    assert.ok(open?.getAttribute("aria-description")?.split(" · ").includes(child.cardLine));
    const title = card.querySelector("[data-demo-row-title]");
    assert.equal(title?.getAttribute("data-hover-label"), `${title?.textContent} · ${child.cardLine}`);
  }
  assert.equal(document.querySelector('[data-queue-band="attention"]')?.textContent, "Needs you1");
  assert.equal(buttonsIn(row).some(button => /Cancel|Retry/u.test(button.getAttribute("aria-label") ?? button.textContent)), false);
  assert.equal(child.actions.some(action => /Cancel|Retry/u.test(action.label)), false);
  await act(async () => { row.click(); });
  assert.equal(selected(), runId);
  const refused = f.canonical.kernel.execute(cancel);
  assert.ok(refused.state === "rejected");
  assert.equal(refused.code, "RUN_CANCEL_SAVE_UNRESOLVED");
  assert.equal(f.current(runId).lifecycle.state, "queued");
  assert.equal(database.authority.writeIntents.get(writeIntentId)?.status, "parked");
  assert.equal(database.authority.writeAttempts.listByIntent(writeIntentId).length, 1);
  assert.equal(f.filing.imports(), 1);
});
