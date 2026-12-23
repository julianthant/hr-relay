// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it } from "vitest";
import { CommandIdSchema } from "../../../src/rules/identity/ids.js";
import { commandId, commandRow, firstItem, harness, tick, unmountInboxHarness } from "../../support/helpers/dashboard/inbox-wiring-harness.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(unmountInboxHarness);

it("marks a served command notice read once its result has opened", async () => {
  const h = await harness();
  h.setRows([commandRow("command-refused")]);
  const client = { ...h.client, notificationTarget: async () => ({ kind: "command-result" as const, commandId: CommandIdSchema.parse(commandId) }) };
  const scope = { ...h.binding.scope, client };
  await h.render(true, { ...h.binding, scope }, client);
  assert.equal(firstItem(h.value).read, false);
  const steps: string[] = [];
  await act(async () => {
    h.value.open(firstItem(h.value), { current: () => true, ignored: () => steps.push("ignored"), refused: () => steps.push("refused"),
      opened: () => steps.push("opened"), navigate: (target, opened) => { steps.push(target.kind); opened(); } });
    await tick();
    await tick();
  });
  assert.deepEqual(steps, ["command-result", "opened"]);
  assert.deepEqual(h.commands.map(command => command.type), ["notification-read"]);
  assert.equal(firstItem(h.value).read, true);
});
