// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it } from "vitest";
import { harness, publication, row, shownIds, unmountInboxHarness } from "../../support/helpers/dashboard/inbox-wiring-harness.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(unmountInboxHarness);

const completed = (n: number, revision = 1) => row("verified-done", { notificationId: `00000000-0000-4000-8000-00000000060${n}`, revision,
  link: { kind: "run", runId: `00000000-0000-4000-8000-00000000070${n}` }, context: { state: "available", subject: `Person ${n}`, workflow: "Person Lookup" } });

type Harness = Awaited<ReturnType<typeof harness>>;
const sent = (h: Harness) => h.commands.map(command => "members" in command.target
  ? command.target.members.map(member => [member.notificationId, Number(member.expectedVersion)]) : []);

describe("erasing one row of several people", () => {
  it("erases exactly the rendered members in one command while another arrives", async () => {
    const h = await harness();
    const [first, second, late] = [completed(1, 4), completed(2), completed(3)];
    h.setRows([first, second]);
    await h.render();
    const rendered = h.value;
    let erased: Promise<boolean> | undefined;
    await act(async () => {
      for (const listener of h.listeners) listener(publication(late));
      erased = rendered.clear(second.notificationId, first.notificationId);
      await erased;
    });
    assert.equal(await erased, true);
    assert.deepEqual(sent(h), [[[first.notificationId, 4], [second.notificationId, 1]]]);
    assert.deepEqual(shownIds(h.value), [late.notificationId]);
    assert(h.value.state.state === "ready");
    assert.equal(h.value.state.items[0].read, false);
  });

  it("keeps the revision on screen when a member repeats before the erase", async () => {
    const h = await harness();
    const [first, second] = [completed(1), completed(2)];
    h.setRows([first, second]);
    await h.render();
    const rendered = h.value;
    const repeated = completed(1, 2);
    await act(async () => {
      h.setRows([repeated, second]);
      for (const listener of h.listeners) listener(publication(repeated));
      await rendered.clear(first.notificationId, second.notificationId);
    });
    assert.deepEqual(sent(h), [[[first.notificationId, 1], [second.notificationId, 1]]]);
    assert.equal(shownIds(h.value).includes(first.notificationId), true);
  });

  it("brings every member back when the command is refused", async () => {
    const h = await harness();
    const rows = [completed(1), completed(2)];
    h.setRows(rows);
    await h.render();
    h.refuseClear();
    await act(async () => { assert.equal(await h.value.clear(rows[0].notificationId, rows[1].notificationId), false); });
    assert.deepEqual(shownIds(h.value).sort(), rows.map(entry => entry.notificationId));
  });
});
