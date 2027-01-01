// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { ConfirmCommandDialog, type PendingCommand } from "../../../../../src/dashboard/surfaces/shared/actions/actions.js";
import { ActionDescriptorWireSchema } from "../../../../../src/models/dashboard/actions.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

const FINAL = "Final: a cancelled run is never resumed.";

function pendingCancel(key: string, subject: string, body: string | undefined): PendingCommand {
  const action = ActionDescriptorWireSchema.parse({ key, kind: "command", command: "cancel", expectedVersion: 1, label: "Cancel", intent: "destructive", icon: "cancel",
    placement: ["footer"], confirm: { title: "Cancel this", confirmLabel: "Cancel it", tone: "destructive", ...(body === undefined ? {} : { body }) } });
  assert.ok(action.kind === "command");
  return { action, target: { runId: "run-1", expectedVersion: 1 }, subject, traceId: "trace-1", workflowLabel: "Contacts" };
}

it.each([
  { name: "a run", key: "cancel", subject: "Ann Lee", body: FINAL, expected: `Cancels Ann Lee. ${FINAL}` },
  { name: "a group with its size", key: "cancel-tree", subject: "August", body: `Cancels the group and its 2 delegated members. ${FINAL}`,
    expected: `Cancels August and its 2 delegated members. ${FINAL}` },
  { name: "a group without a served text", key: "cancel-tree", subject: "August", body: undefined, expected: "Cancels August and its people." },
])("the cancel question names $name", async ({ key, subject, body, expected }) => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(createElement(ConfirmCommandDialog, {
    pending: pendingCancel(key, subject, body), onCancel: () => undefined, onConfirm: () => undefined, restoreFocus: () => undefined,
  })));
  assert.ok(document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent?.includes(expected));
});
