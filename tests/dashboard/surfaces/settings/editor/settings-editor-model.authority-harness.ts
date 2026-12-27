import { afterAll,afterEach } from "vitest";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { act,createElement } from "react";
import { createRoot } from "react-dom/client";
import type { DashboardClient } from "../../../../../src/dashboard/client/index.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../../../src/dashboard/state/client-context.js";
import { useEditableSettings } from "../../../../../src/dashboard/surfaces/settings/editor/settings-editor-model.js";
import type { EditableSettingsWire } from "../../../../../src/models/dashboard/settings-editor.js";
import { FixtureCommandBinding } from "../../../../support/helpers/dashboard/command-binding.js";
import { createRowStore, type RowStoreWriter } from "../../../../../src/dashboard/client/index.js";
import { StreamRowSchema } from "../../../../../src/models/dashboard/subscription.js";
import { syntheticSettingsAuthority } from "../../../../support/helpers/dashboard/settings-harness.js";
import { useWorkspaceCatalog } from "../../../../../src/dashboard/app/workspace-catalog-model.js";
import { useWorkspaceScope } from "../../../../../src/dashboard/app/workspace-command-scope-model.js";
import { useWorkspaceDay } from "../../../../../src/dashboard/app/workspace-day-model.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { FIXTURE_BOOTSTRAP } from "../../../../support/fixtures/dashboard/fixture-bootstrap.js";

export function deliverSettingsRow(rows: RowStoreWriter, document: EditableSettingsWire): void {
  rows.apply([StreamRowSchema.parse({ model: "settings", key: "editable", value: { state: "available", value: document } })]);
}

export const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

export const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

export async function setup() {
  const authority = await syntheticSettingsAuthority(profileFixtures.create);
  cleanups.push(authority.close);
  const initial = authority.read();
  authority.apply({ "actor.label": { set: "Newer saved values" } });
  const newer = authority.read();
  let read = () => Promise.resolve(newer);
  const writes: unknown[] = [];
  const problems: string[] = [];
  const client = { editableSettings: () => read(),
    executeCommand: (request: unknown) => {
      writes.push(request);
      throw new Error("unexpected write");
    } } as unknown as DashboardClient;
  const rows = createRowStore();
  let controller: ReturnType<typeof useEditableSettings> | undefined;
  function Harness({ actorId, descriptorFingerprint }: { actorId: string; descriptorFingerprint: string }) {
    controller = useEditableSettings({ actorId, descriptorFingerprint, onSaveProblem: problem => problems.push(problem.title) });
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  const render = async (currentClient = client, actorId = "local-operator", descriptorFingerprint = "d".repeat(64), requestKey = 0) => {
    await act(async () => root.render(createElement(DashboardClientProvider, { client: currentClient,
      children: createElement(FixtureCommandBinding, { actorId, requestKey, rows,
        children: createElement(Harness, { actorId, descriptorFingerprint }) }) })));
  };
  const { binding, workspace } = workspaceHarness(root, Harness);
  await render();
  return { binding, workspace, problems, authority, initial, newer, client, writes, render, deliver: () => deliverSettingsRow(rows, authority.read()),
    controller: () => {
      assert.ok(controller);
      return controller;
    },
    setRead(value: typeof read) { read = value; } };
}

function workspaceHarness(root: ReturnType<typeof createRoot>, Harness: (props: { actorId: string; descriptorFingerprint: string }) => null) {
  let active: ReturnType<typeof useWorkspaceScope>["binding"] | undefined;
  function Workspace({ epoch, actorId }: { actorId: string; epoch: { client: DashboardClient; bootstrap: typeof FIXTURE_BOOTSTRAP; profileTarget: { profileId: string; epoch: number } } }) {
    const { bootstrap, profileTarget } = epoch;
    const catalog = useWorkspaceCatalog(bootstrap, () => ({ ...MOCK_WORKFLOW_COMPOSITION([]), servedDay: false }));
    const route = { start: false };
    const authority = { epoch, profileTarget, route, catalog: catalog.workflowCatalog, workflowId: "" };
    const dayView = useWorkspaceDay(epoch, route, catalog);
    const { binding } = useWorkspaceScope({ authority, actorId, dayView, toast: () => "" });
    active = binding;
    const children = createElement(Harness, { actorId, descriptorFingerprint: bootstrap.descriptorHash });
    return createElement(DashboardCommandBindingProvider, { binding, children });
  }
  const workspace = async (currentClient: DashboardClient, profileId: string, revision: number, actorId: string = FIXTURE_BOOTSTRAP.actor.id) => {
    const epoch = Object.freeze({ client: currentClient, bootstrap: structuredClone(FIXTURE_BOOTSTRAP), profileTarget: { profileId, epoch: revision } });
    await act(async () => root.render(createElement(DashboardClientProvider, { client: currentClient, children: createElement(Workspace, { epoch, actorId }) })));
  };
  return { workspace, binding: () => {
    assert.ok(active);
    return active;
  } };
}
