// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { READBACK_WAITS_MS } from "../../../../src/dashboard/app/commands/command-readback.js";
import { projectWorkflowStartSteps } from "../../../../src/backend/runs/queries/bootstrap.js";
import { launchModes } from "../../../../src/backend/runs/start/launch-modes.js";
import { projectStartRows, startRowWire } from "../../../../src/backend/runs/start/step-selection.js";
import { registerWorkbookReadRoutes } from "../../../../src/backend/transports/http/routes/workbook-reads.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { deriveItemId } from "../../../../src/rules/identity/logical-item.js";
import { StartPlanRequestSchema, type StartPlanWire } from "../../../../src/models/dashboard/start-plan.js";
import { OnboardingCanonicalValueSchema } from "../../../../src/models/workflows/onboarding/input.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { launchApp, launchClient } from "../../../support/fixtures/run-launch-fixtures.js";
import { syntheticOnboarding } from "../../../support/fixtures/onboarding-module.js";
import { singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { createBoundProfileFixture, createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createWorld, onboardingPlanner, openOnboarding } from "../../../support/helpers/backend/onboarding-roster.js";
import { unexpectedWorkbookSync } from "../../../support/helpers/backend/workbook-sync.js";
import { createMountedRerunWorld } from "../../../support/helpers/dashboard/mounted-rerun-world.js";
import { chooseReference } from "../../../support/helpers/dashboard/run-start-dialog-controls.js";
import { heldStartReadiness } from "../../../support/helpers/held-start-readiness.js";
import { JOURNEY_HIRE_EMAIL } from "../../../support/helpers/onboarding-journey-data.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const world = createMountedRerunWorld(profileFixtures.create);
const { setup, text, button, press, checkbox, fill, mount, unmount } = world;
afterEach(world.cleanup);
type Harness = Awaited<ReturnType<typeof setup>>;

const START = "Start dry run";
const EDITED_START = "Start live run";
const WAIT = { timeout: 10_000 };
const MESSAGE = /not confirmed|readback|Replay|previous submission|Run not started/iu;
const UNANSWERED = "The run may have started, check the Queue first";
const says = () => [...document.querySelectorAll('[role="dialog"] [role="status"]')].some(node => node.textContent === UNANSWERED);
const typed = () => {
  const box = document.querySelector("textarea");
  assert.ok(box);
  return box;
};
const drawn = () => document.querySelector('[role="dialog"]') !== null;

async function enter(eid: string) {
  await fill(typed(), eid);
  await press("Next");
  if (!checkbox("Dry run").matches(":checked")) await act(async () => checkbox("Dry run").click());
}
async function openWith(h: Harness, client: DashboardClient = h.client) {
  const replaceBinding = await mount(h, undefined, client);
  await enter("10812345");
  return replaceBinding;
}
async function unlocked() {
  await vi.waitFor(() => assert.equal(button(START).disabled, false), WAIT);
  assert.equal(text().includes(UNANSWERED), false);
}
async function closed() {
  await vi.waitFor(() => assert.equal(drawn(), false), WAIT);
  assert.equal(text().includes(UNANSWERED), false);
}

function counted(h: Harness, read: DashboardClient["startCommandResult"] = (id, signal) => h.client.startCommandResult(id, signal)) {
  const seen = { reads: 0 };
  const startCommandResult: DashboardClient["startCommandResult"] = (id, signal) => {
    seen.reads += 1;
    return read(id, signal);
  };
  return { seen, client: { ...h.client, startCommandResult } };
}
async function stillLocked(seen: Readonly<{ reads: number }>, start = START, first = "1 Input") {
  const past = seen.reads + READBACK_WAITS_MS.length + 1;
  await vi.waitFor(() => assert.ok(seen.reads >= past), WAIT);
  assert.equal(button(start).disabled, true);
  assert.equal(button(first).disabled, true);
  assert.equal(says(), true);
  assert.equal(button("Close").disabled, false);
  assert.doesNotMatch(text(), MESSAGE);
}
function runOf(h: Harness) {
  const runs = h.database.authority.runs.listByWorkflow(h.descriptor.id);
  assert.equal(runs.length, 1);
  return runs[0];
}
function end(h: Harness) {
  const run = runOf(h);
  const ended = h.kernel.execute({ commandId: h.ids.uuid(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    family: "run", type: "cancel", target: { runId: run.envelope.runId, expectedVersion: run.version } });
  assert.equal(ended.state, "applied");
}
async function edit() {
  await act(async () => checkbox("Dry run").click());
}

const { descriptor } = syntheticOnboarding;
const steps = projectWorkflowStartSteps(descriptor);
type Roster = Awaited<ReturnType<typeof openOnboarding>>;
function rehireTransport({ database, clock, kernel, planner, library, profilePath }: Pick<Roster, "database" | "clock" | "kernel" | "planner" | "library" | "profilePath">) {
  const lifecycle = testRunService(database, clock, descriptor);
  const app = launchApp({ descriptor, database, clock, kernel, planner, lifecycle, authorityPath: profilePath });
  registerWorkbookReadRoutes(app, { workbooks: { library, workflows: [descriptor] } });
  return launchClient(app);
}

async function choosePeople() {
  await chooseReference("Synthetic.xlsx");
  await press("Synthetic.xlsx worksheets, archive");
  const [archive, people] = document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]');
  assert.deepEqual([archive.textContent, people.textContent], ["archive", "people"]);
  await act(async () => people.click());
  await act(async () => archive.click());
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Find a worksheet"]');
  assert.ok(search);
  await act(async () => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await vi.waitFor(() => {
    const rows = document.querySelectorAll('table[aria-label="Saved spreadsheet rows"] tbody tr');
    assert.deepEqual([...rows].map(row => row.textContent), [`people · Row 2${JOURNEY_HIRE_EMAIL}`]);
    assert.equal(button("Next").disabled, false);
  }, WAIT);
}

async function reviewRehire(clock: Roster["clock"], client: DashboardClient) {
  const surface = descriptor.surfaces.inputRun;
  assert.ok(surface);
  assert.equal(launchModes(descriptor).state, "live");
  const workflow = { workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
    icon: descriptor.icon, categoryId: descriptor.category, role: syntheticOnboarding.role, enqueue: descriptor.enqueue,
    requiredWorkbookFields: [...descriptor.requiredWorkbookFields], workbookReference: descriptor.workbookReference,
    steps, rows: projectStartRows(descriptor).map(startRowWire), inputRun: { state: "present" as const, surface } };
  await mount({ workflow, descriptor, clock, client }, undefined);
  await vi.waitFor(() => assert.equal(button("Add spreadsheet").disabled, false), WAIT);
  const mode = document.querySelector<HTMLInputElement>('[role="dialog"] input[type="radio"][name^="Hire mode-"][value="rehire"]');
  assert.ok(mode, text());
  await act(async () => mode.click());
  await choosePeople();
  assert.ok(mode.isConnected && mode.checked);
  await press("Next");
  await vi.waitFor(() => assert.equal(button(EDITED_START).disabled, false), WAIT);
  assert.doesNotMatch(text(), MESSAGE);
  assert.equal(says(), false);
}

function queuedRehire(database: Roster["database"]) {
  const { runs, writeIntents, writeAttempts } = database.authority;
  const stored = runs.listByWorkflow(descriptor.id);
  assert.equal(stored.length, 1);
  const [run] = stored;
  assert.ok(run);
  assert.equal(run.lifecycle.state, "queued");
  assert.equal(run.envelope.dryRun, false);
  assert.equal(run.envelope.itemId, deriveItemId(descriptor.id, JOURNEY_HIRE_EMAIL));
  const input = OnboardingCanonicalValueSchema.parse(run.input.parsed.value);
  assert.equal(input.mode, "rehire");
  assert.equal(input.email, JOURNEY_HIRE_EMAIL);
  const intents = writeIntents.listByRun(run.envelope.runId);
  assert.deepEqual(intents.flatMap(intent => writeAttempts.listByIntent(intent.writeIntentId)), []);
  assert.deepEqual(intents, []);
  return run.envelope.runId;
}

describe("a Start whose answer is lost", () => {
  it("replans Rehire after reload in a fresh session without reading the lost Start or queuing a duplicate", async () => {
    const profile = await createBoundProfileFixture();
    const state = createWorld(async () => profile);
    const { world: backend } = state;
    const reads: string[] = [];
    const release = Promise.withResolvers<void>();
    try {
      const f = await openOnboarding(state, "unique", { mode: "rehire", rosterEmail: JOURNEY_HIRE_EMAIL });
      const before = profile.machine.readProfileRegistry();
      assert.ok(before.activeProfileId);
      const first = rehireTransport(f);
      let recorded = false;
      await reviewRehire(f.clock, { ...first.client, async startCommandResult(id, signal) {
        reads.push(id);
        const receipt = await first.client.startCommandResult(id, signal);
        recorded = receipt.state === "recorded" && receipt.result.state === "applied";
        await release.promise;
        return receipt;
      } });
      first.loseResponse();
      await press(EDITED_START);
      await vi.waitFor(() => assert.equal(recorded, true), WAIT);
      assert.equal(says(), true);
      assert.equal(button(EDITED_START).disabled, true);
      assert.deepEqual([first.submissions.length, first.finalCommands.length], [1, 1]);
      const command = StartCommandRequestSchema.parse(first.finalCommands[0]);
      const request = StartPlanRequestSchema.parse(first.submissions[0]);
      assert.deepEqual(request.submissions, [{ email: JOURNEY_HIRE_EMAIL, mode: "rehire" }]);
      assert.deepEqual(request.workbookReferences, [{ ...f.selection, selectedRow: { sheetId: "people", rowId: "people-person" } }]);
      assert.deepEqual(request.selectedStepKeys, steps.filter(step => step.includedByDefault).map(step => step.key));
      assert.deepEqual([...reads], [command.commandId]);
      const audit = f.database.authority.commandAudits.findByCommand(command.commandId);
      assert.ok(audit);
      assert.equal(audit.result.state, "applied");
      const runId = queuedRehire(f.database);
      assert.equal(singleAppliedRunId(audit.result), runId);
      assert.deepEqual(f.writeCalls, []);
      assert.equal(window.sessionStorage.length, 0);
      await unmount();
      document.body.replaceChildren();
      release.resolve();

      assert.equal(backend.openDatabases[0], f.database);
      backend.openDatabases[0] = profile.renewAfterSessionChange(f.database, f.clock);
      backend.openDatabases[0].close();
      backend.openDatabases.pop();
      const after = profile.machine.readProfileRegistry();
      assert.equal(after.activeProfileId, before.activeProfileId);
      assert.ok(after.sessionGeneration > before.sessionGeneration);
      const h = await backend.createHarness(undefined, { profile, descriptors: [descriptor] });
      const library = createWorkbookLibraryService({ repository: h.database.authority.workbooks, clock: h.clock, sync: unexpectedWorkbookSync });
      const { planner } = onboardingPlanner({ h: { ...h, plannerIds: f.plannerIds }, library }, descriptor);
      const fresh = rehireTransport({ ...h, planner, library, profilePath: profile.path });
      const plans: StartPlanWire[] = [];
      await reviewRehire(h.clock, { ...fresh.client, startCommandResult(id, signal) {
        reads.push(id);
        return fresh.client.startCommandResult(id, signal);
      }, async submitStartPlan(input) {
        const plan = await fresh.client.submitStartPlan(input);
        plans.push(plan);
        return plan;
      } });
      await press(EDITED_START);
      await vi.waitFor(() => assert.ok(text().includes(`people · Row 2: ${JOURNEY_HIRE_EMAIL} already has a run in progress`)), WAIT);
      assert.equal(button("Go to queue").disabled, false);
      assert.equal(button(EDITED_START).disabled, true);
      assert.equal(says(), false);
      assert.deepEqual(reads, [command.commandId]);
      assert.deepEqual(fresh.submissions, first.submissions);
      assert.equal(plans.length, 1);
      assert.notEqual(plans[0].startPlanId, command.target.startPlanId);
      assert.deepEqual(plans[0].planned, []);
      assert.deepEqual(plans[0].refused, [{ entry: 1, code: "active-run-exists", message: "This item already has an active run" }]);
      assert.equal(fresh.finalCommands.length, 0);
      assert.equal(queuedRehire(h.database), runId);
      assert.deepEqual(h.database.authority.commandAudits.findByCommand(command.commandId), audit);
      assert.deepEqual(h.writeCalls, []);
    } finally {
      await unmount();
      release.resolve();
      for (const database of backend.openDatabases) database.close();
      await profile.close();
    }
  });

  it("closes as after a normal start when the start was recorded", async () => {
    const h = await setup();
    await openWith(h);
    h.loseResponse();
    await press(START);
    await closed();
    assert.doesNotMatch(text(), MESSAGE);
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, 1);
    assert.equal(window.sessionStorage.length, 0);
  });

  it("stays open with its input when the request was lost, and Start again sends the same command", async () => {
    const h = await setup();
    await openWith(h);
    h.loseRequest();
    await press(START);
    await unlocked();
    assert.equal(drawn(), true);
    assert.doesNotMatch(text(), MESSAGE);
    assert.equal(window.sessionStorage.length, 0);
    assert.equal(h.queueRoots.length, 0);
    await press("1 Input");
    assert.equal(typed().value, "10812345");
    await press("Next");
    await press(START);
    await closed();
    assert.equal(h.submissions.length, 1, "the reviewed plan is used again");
    assert.equal(h.finalCommands.length, 2);
    assert.deepEqual(h.finalCommands[1], h.finalCommands[0]);
    assert.equal(h.queueRoots.length, 1);
  });

  it("starts one run when the request arrives late and Start is pressed again", async () => {
    const h = await setup();
    await openWith(h);
    h.loseRequest();
    await press(START);
    await unlocked();
    assert.equal((await h.client.executeCommand(h.finalCommands[0])).state, "applied");
    const roots = h.queueRoots;
    assert.equal(roots.length, 1);
    await press(START);
    await closed();
    assert.deepEqual(h.finalCommands.at(-1), h.finalCommands[0]);
    assert.deepEqual(h.queueRoots, roots);
  });

  it("starts one run when the late request follows a new plan for the same item", async () => {
    const h = await setup();
    await openWith(h);
    h.loseRequest();
    await press(START);
    await unlocked();
    const late = h.finalCommands[0];
    await press("Close");
    await press("Run workflow");
    await enter("10812345");
    await press(START);
    await closed();
    const roots = h.queueRoots;
    assert.equal(roots.length, 1);
    assert.equal((await h.client.executeCommand(late)).state, "rejected");
    assert.deepEqual(h.queueRoots, roots);
  });

  it("finds the recorded start through the restarted backend", async () => {
    const h = await setup();
    const answer = Promise.withResolvers<never>();
    const before: DashboardClient = { ...h.client,
      startCommandResult: () => Promise.reject(new Error("the old backend is gone")),
      executeCommand: async input => {
        await h.client.executeCommand(input);
        return answer.promise;
      } };
    const replaceBinding = await openWith(h, before);
    await press(START);
    assert.equal(h.queueRoots.length, 1);
    await replaceBinding({ ...h.client });
    await act(async () => answer.reject(new Error("connection lost")));
    await closed();
    assert.doesNotMatch(text(), MESSAGE);
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, 1);
  });

  it.each(["recorded", "not recorded"] as const)("says and keeps nothing after a page reload when the start was %s", async state => {
    const h = await setup();
    await openWith(h);
    if (state === "recorded") h.loseResponse();
    else h.loseRequest();
    await press(START);
    await vi.waitFor(() => assert.equal(h.finalCommands.length, 1), WAIT);
    await unmount();
    document.body.replaceChildren();
    assert.equal(window.sessionStorage.length, 0);
    const roots = h.queueRoots;
    assert.equal(roots.length, state === "recorded" ? 1 : 0);
    await openWith(h);
    assert.doesNotMatch(text(), MESSAGE);
    await press(START);
    if (state === "not recorded") await closed();
    else await vi.waitFor(() => assert.equal(h.submissions.length, 2), WAIT);
    assert.equal(h.queueRoots.length, 1, "the item never gets two active runs");
  });

  it("starts another run while the first answer is still out", async () => {
    const h = await setup();
    const answer = Promise.withResolvers<never>();
    let first = true;
    const client: DashboardClient = { ...h.client, executeCommand: async input => {
      const reply = await h.client.executeCommand(input);
      if (!first) return reply;
      first = false;
      return answer.promise;
    } };
    await openWith(h, client);
    await press(START);
    await press("Close");
    await press("Run workflow");
    await enter("10812346");
    await press(START);
    await closed();
    assert.equal(h.finalCommands.length, 2);
    assert.equal(h.queueRoots.length, 2);
    await act(async () => answer.reject(new Error("connection lost")));
    assert.doesNotMatch(text(), MESSAGE);
    assert.equal(h.queueRoots.length, 2);
  });

  it("sends one command for two quick presses", async () => {
    const h = await setup();
    await openWith(h);
    h.loseResponse();
    await unlocked();
    await act(async () => {
      button(START).click();
      button(START).click();
    });
    await closed();
    assert.equal(h.submissions.length, 1);
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, 1);
  });
});

describe("a Start that Relay cannot answer for yet", () => {
  async function undecided() {
    const readiness = heldStartReadiness();
    const h = await setup(readiness.create);
    const release = Promise.withResolvers<() => void>();
    const { seen, client } = counted(h);
    await openWith(h, { ...client, executeCommand: async input => {
      release.resolve(readiness.holdNext());
      void h.client.executeCommand(input);
      throw new Error("connection lost");
    } });
    await press(START);
    await stillLocked(seen);
    assert.equal(h.queueRoots.length, 0);
    return { h, release: await release.promise };
  }

  it("stays locked while the start is undecided, and closes when it runs", async () => {
    const { h, release } = await undecided();
    release();
    await closed();
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, 1);
  });

  it("stays locked while the start is undecided, and rebuilds the plan when it is refused as expired", async () => {
    const { h, release } = await undecided();
    h.clock.advanceWall(601_000);
    release();
    await vi.waitFor(() => assert.match(text(), /The plan expired and was rebuilt\. Review it again\./u), WAIT);
    await unlocked();
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, 0);
  });

  it("stays locked while no answer can be read, also after an early answer that the start is not known", async () => {
    const h = await setup();
    let reachable = false;
    let early = true;
    const { seen, client } = counted(h, async (id, signal) => {
      if (reachable) return h.client.startCommandResult(id, signal);
      if (!early) throw new Error("connection lost");
      early = false;
      return { state: "unavailable" };
    });
    await openWith(h, client);
    h.loseResponse();
    await press(START);
    await stillLocked(seen);
    reachable = true;
    await closed();
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, 1);
  });

  it("unlocks with the same command once Relay is back and does not know the start", async () => {
    const h = await setup();
    let reachable = false;
    const { seen, client } = counted(h, async (id, signal) => {
      if (!reachable) throw new Error("connection lost");
      return h.client.startCommandResult(id, signal);
    });
    await openWith(h, client);
    h.loseRequest();
    await press(START);
    await stillLocked(seen);
    reachable = true;
    await unlocked();
    await press(START);
    await closed();
    assert.deepEqual(h.finalCommands[1], h.finalCommands[0]);
    assert.equal(h.queueRoots.length, 1);
  });

  it("can be closed while it is locked, and a start that arrives later gets its run", async () => {
    const h = await setup();
    const { seen, client } = counted(h, () => Promise.reject(new Error("connection lost")));
    await openWith(h, client);
    h.loseRequest();
    await press(START);
    await stillLocked(seen);
    await press("Close");
    assert.equal(drawn(), false);
    assert.equal((await h.client.executeCommand(h.finalCommands[0])).state, "applied");
    assert.equal(h.queueRoots.length, 1);
    assert.doesNotMatch(text(), MESSAGE);
    await press("Run workflow");
    assert.equal(text().includes(UNANSWERED), false);
    await enter("10812346");
    await press(START);
    await closed();
    assert.equal(h.queueRoots.length, 2);
  });
});

describe("a one-click Rerun whose answer is lost", () => {
  async function lostRerun() {
    const h = await setup();
    const source = await h.completeSource(true);
    const before = h.queueRoots.length;
    let reachable = false;
    const { seen, client } = counted(h, async (id, signal) => {
      if (!reachable) throw new Error("connection lost");
      return h.client.startCommandResult(id, signal);
    });
    h.loseResponse();
    await mount(h, source, client, true);
    await vi.waitFor(() => assert.equal(drawn(), true), WAIT);
    assert.equal(h.finalCommands.length, 1, "the dialog appears only after the start was sent");
    await stillLocked(seen, START, "1 Steps");
    return { h, before, reach: () => { reachable = true; } };
  }

  it("shows its locked dialog, which closes when the start is found", async () => {
    const { h, before, reach } = await lostRerun();
    reach();
    await closed();
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, before + 1);
  });

  it("can be closed while Relay has not answered", async () => {
    const { h, before } = await lostRerun();
    await press("Close");
    assert.equal(drawn(), false);
    assert.equal(text().includes(UNANSWERED), false);
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, before + 1);
  });
});

describe("an edited plan after an unanswered Start", () => {
  async function unanswered(createPreflight?: Parameters<typeof setup>[0]) {
    const h = await setup(createPreflight);
    const sent: unknown[] = [];
    const { seen, client } = counted(h);
    await openWith(h, { ...client, executeCommand: input => {
      sent.push(input);
      return h.client.executeCommand(input);
    } });
    h.loseRequest();
    await press(START);
    await unlocked();
    assert.equal(sent.length, 1);
    return { h, sent, seen };
  }

  it.each(["still runs", "already ended"] as const)("sends no second start when the first one arrived meanwhile and %s", async state => {
    const { h, sent } = await unanswered();
    await edit();
    assert.equal((await h.client.executeCommand(sent[0])).state, "applied");
    if (state === "already ended") end(h);
    await press(EDITED_START);
    if (state === "already ended") await closed();
    else await vi.waitFor(() => assert.match(text(), /already has a run in progress/iu), WAIT);
    assert.equal(sent.length, 1);
    assert.equal(h.queueRoots.length, 1);
  });

  it("waits while Relay still decides the first start, and then sends no second one", async () => {
    const readiness = heldStartReadiness();
    const { h, sent, seen } = await unanswered(readiness.create);
    await edit();
    const release = readiness.holdNext();
    const late = h.client.executeCommand(sent[0]);
    await vi.waitFor(async () => assert.equal((await h.client.startCommandResult(StartCommandRequestSchema.parse(sent[0]).commandId)).state, "pending"), WAIT);
    await press(EDITED_START);
    await stillLocked(seen, EDITED_START);
    assert.equal(sent.length, 1);
    release();
    assert.equal((await late).state, "applied");
    await closed();
    assert.equal(sent.length, 1);
    assert.equal(h.queueRoots.length, 1);
  });

  it("starts once when Relay still does not know the first start, which is refused when it arrives", async () => {
    const { h, sent } = await unanswered();
    h.clock.advanceWall(1_000);
    await edit();
    await press(EDITED_START);
    await closed();
    assert.equal(sent.length, 2);
    assert.equal(h.queueRoots.length, 1);
    end(h);
    assert.equal((await h.client.executeCommand(sent[0])).state, "rejected");
    assert.equal(h.queueRoots.length, 1);
  });

  it("starts another item at once", async () => {
    const { h, sent, seen } = await unanswered();
    const { reads } = seen;
    await press("1 Input");
    await enter("10812346");
    await press(START);
    await closed();
    assert.equal(seen.reads, reads, "the first start is not looked up for another item");
    assert.equal(sent.length, 2);
    assert.equal((await h.client.executeCommand(sent[0])).state, "applied");
    assert.equal(h.queueRoots.length, 2);
  });
});
