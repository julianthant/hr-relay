// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createMountedRerunWorld } from "../../../support/helpers/dashboard/mounted-rerun-world.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const world = createMountedRerunWorld(profileFixtures.create);
const { setup, text, button, press, checkbox, fill, mount, unmount } = world;
afterEach(world.cleanup);
type Harness = Awaited<ReturnType<typeof setup>>;

const START = "Start dry run";
const WAIT = { timeout: 10_000 };
const MESSAGE = /not confirmed|readback|Replay|previous submission|Run not started/iu;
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
const unlocked = () => vi.waitFor(() => assert.equal(button(START).disabled, false), WAIT);
const closed = () => vi.waitFor(() => assert.equal(drawn(), false), WAIT);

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
