// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, startTransition, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { useRunLaunch } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { RunLaunchHost } from "../../../../src/dashboard/surfaces/run-start/run-launch.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import * as lookup from "../../../../src/dashboard/surfaces/run-start/run-launch-lookup.js";
import { READBACK_WAITS_MS } from "../../../../src/dashboard/app/commands/command-readback.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createMountedRerunWorld } from "../../../support/helpers/dashboard/mounted-rerun-world.js";
import { heldStartReadiness } from "../../../support/helpers/held-start-readiness.js";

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
function heldResult(h: Harness) {
  const proof = Promise.withResolvers<void>();
  const result = counted(h, async (id, signal) => {
    await proof.promise;
    return h.client.startCommandResult(id, signal);
  });
  return { ...result, proof };
}
function fallbackScreen(h: Harness, backend: DashboardClient, source: Awaited<ReturnType<Harness["completeSource"]>> | undefined) {
  const answer = Promise.withResolvers<never>();
  const client: DashboardClient = { ...backend, executeCommand: async input => {
    await h.client.executeCommand(input);
    return answer.promise;
  } };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const feedback = vi.fn(), applied = vi.fn(), close = vi.fn();
  const actorId = "local-operator";
  const catalog = buildWorkflowCatalog([h.workflow], servedFixtureSources([h.workflow]));
  const blocked = Promise.withResolvers<void>();
  const Suspend = vi.fn((): never => { throw blocked.promise; });
  function Launcher() {
    const controller = useRunLaunch(false, "launch-main");
    const launch = () => source === undefined ? controller.openStart()
      : controller.openRerun({ runId: source.envelope.runId, expectedVersion: source.version }, undefined, true);
    const setOpen = (open: boolean) => {
      if (!open) close();
      controller.setOpen(open);
    };
    return createElement("main", { id: "launch-main", tabIndex: -1 },
      createElement("button", { onClick: launch }, source ? "Rerun source" : "Run workflow"),
      createElement(RunLaunchHost, { controller: { ...controller, setOpen }, catalog, panelWorkflowId: h.descriptor.id, actorId, onApplied: applied }));
  }
  async function render(hidden: boolean, replacement?: DashboardClient) {
    const content = createElement(Suspense, { fallback: "Launch hidden" }, createElement(Launcher), hidden && createElement(Suspend));
    const binding = createElement(FixtureCommandBinding, { actorId, nowIso: h.clock.now().toISOString(), feedback, children: content });
    const draw = () => root.render(createElement(DashboardClientProvider, { client: replacement ?? client,
      children: createElement(DashboardAccessContext, { value: "installed" }, createElement(ToastProvider, { children: binding })) }));
    await act(async () => replacement ? startTransition(draw) : draw());
  }
  return { render, client, answer, Suspend, feedback, applied, close, dispose: async () => act(async () => root.unmount()) };
}
async function loseAcrossFallback(h: Harness, oneClick: boolean) {
  const source = oneClick ? await h.completeSource(true) : undefined;
  const before = h.queueRoots.length;
  const stored = () => h.database.authority.runs.listByWorkflow(h.descriptor.id);
  const original = stored().length;
  const { client, seen, proof } = heldResult(h);
  const screen = fallbackScreen(h, client, source);
  try {
    await screen.render(false);
    await press(oneClick ? "Rerun source" : "Run workflow");
    if (!oneClick) {
      await enter("10812345");
      await press(START);
    }
    await vi.waitFor(() => assert.equal(h.queueRoots.length, before + 1), WAIT);
    assert.equal(h.finalCommands.length, 1);
    await screen.render(true);
    assert.match(text(), /Launch hidden/u);
    await act(async () => screen.answer.reject(new Error("connection lost")));
    await vi.waitFor(() => assert.ok(seen.reads > 0), WAIT);
    assert.match(text(), /Launch hidden/u);
    await screen.render(false);
    assert.doesNotMatch(text(), /Launch hidden/u);
    assert.equal(says(), true);
    assert.equal(button(START).disabled, true);
    assert.equal(button(oneClick ? "1 Steps" : "1 Input").disabled, true);
    assert.equal(h.finalCommands.length, 1);
    const warning = button(START).closest("footer")?.querySelector('[role="status"]')?.textContent;
    return { ...screen, proof, warning, before, stored, original };
  } catch (error) {
    proof.resolve();
    await screen.dispose();
    throw error;
  }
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

describe("a Start whose answer is lost", () => {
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

  it("reads an unanswered rerun through the committed backend during a suspended client change", async () => {
    const h = await setup();
    const source = await h.completeSource(true);
    const { client, seen } = counted(h);
    const screen = fallbackScreen(h, client, source);
    const original = lookup.lookUpStart;
    let committed = false;
    const recovery = vi.spyOn(lookup, "lookUpStart").mockImplementation((command, owner) => {
      committed = owner.binding()?.scope.client === screen.client;
      return original(command, owner);
    });
    try {
      await screen.render(false);
      await press("Rerun source");
      await vi.waitFor(() => assert.equal(h.finalCommands.length, 1), WAIT);
      await screen.render(true, h.client);
      assert.ok(screen.Suspend.mock.calls.length > 0);
      assert.doesNotMatch(text(), /Launch hidden/u);
      await act(async () => screen.answer.reject(new Error("connection lost")));
      await vi.waitFor(() => assert.equal(screen.applied.mock.calls.length, 1), WAIT);
      assert.ok(seen.reads > 0);
      assert.equal(committed, true);
      assert.equal(h.finalCommands.length, 1);
    } finally {
      recovery.mockRestore();
      await screen.dispose();
    }
  });

  it.each(["Start", "one-click Rerun"])("keeps %s locked across a committed fallback until the lost answer is recorded", async mode => {
    const h = await setup();
    const screen = await loseAcrossFallback(h, mode === "one-click Rerun");
    try {
      await act(async () => screen.proof.resolve());
      await closed();
      assert.equal(h.finalCommands.length, 1);
      assert.equal(h.submissions.length, 1);
      assert.equal(h.queueRoots.length, screen.before + 1);
      assert.equal(screen.stored().length, screen.original + 1);
      if (mode === "Start") runOf(h);
      assert.equal(screen.feedback.mock.calls.length, 1);
      assert.equal(screen.applied.mock.calls.length, 1);
      assert.equal(screen.close.mock.calls.length, 1);
      assert.equal(screen.warning, UNANSWERED);
    } finally { await screen.dispose(); }
  });

  it.each(["Close", "unmount"])("retires the pending Start lookup on %s after fallback", async action => {
    const h = await setup();
    const recovery = vi.spyOn(lookup, "lookUpStart");
    let screen: Awaited<ReturnType<typeof loseAcrossFallback>> | undefined;
    try {
      screen = await loseAcrossFallback(h, false);
      const { proof } = screen;
      const [, owner] = recovery.mock.calls[0];
      assert.equal(owner.wanted(), true);
      if (action === "Close") await press("Close");
      else await screen.dispose();
      assert.equal(owner.wanted(), false);
      assert.equal(screen.close.mock.calls.length, action === "Close" ? 1 : 0);
      screen.close.mockClear();
      await act(async () => {
        proof.resolve();
        const result = recovery.mock.results[0];
        assert.ok(result.type === "return");
        await result.value;
      });
      assert.equal(drawn(), false);
      assert.equal(h.finalCommands.length, 1);
      assert.equal(h.queueRoots.length, 1);
      assert.equal(screen.feedback.mock.calls.length, 0);
      assert.equal(screen.applied.mock.calls.length, 0);
      assert.equal(screen.close.mock.calls.length, 0);
      assert.equal(screen.warning, UNANSWERED);
    } finally {
      recovery.mockRestore();
      screen?.proof.resolve();
      if (action === "Close") await screen?.dispose();
    }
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
    await vi.waitFor(() => assert.match(text(), /Review the rebuilt plan/u), WAIT);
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
