// @vitest-environment jsdom

import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { IntakeWorkspace } from "../../../../src/dashboard/surfaces/intake/intake.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import {
  FIXTURE_INTAKE_MANIFEST,
  FIXTURE_INTAKE_MAPPING,
  FIXTURE_INTAKE_RERUN,
  FIXTURE_INTAKE_VALIDATED,
} from "../../../support/fixtures/dashboard/fixture-intake.js";

class MeasurementFreeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", MeasurementFreeResizeObserver);

let mounted: Root | undefined;

afterEach(async () => {
  const root = mounted;
  mounted = undefined;
  if (root !== undefined) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.replaceChildren();
});

async function mountWorkspace(session: IntakeSessionWire): Promise<HTMLElement> {
  const client = { intakeSession: async () => session } as unknown as DashboardClient;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => {
    root.render(createElement(DashboardClientProvider, {
      client,
      children: createElement(IntakeWorkspace, {
        workflowLabel: "Fixture workflow",
        actorId: "fixture-operator",
        supportsDryRun: false,
        sessionId: session.intakeSessionId,
        onClose: () => undefined,
        onEnqueued: () => undefined,
      }),
    }));
  });
  return host;
}

async function openStage(host: HTMLElement, name: string): Promise<void> {
  const tab = [...host.querySelectorAll('[role="tab"]')].find((node) => node.textContent === name);
  assert.ok(tab instanceof HTMLButtonElement, `missing ${name} tab`);
  await act(async () => {
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  });
  assert.equal(tab.getAttribute("aria-selected"), "true");
}

describe("Intake renders each stage through the workspace", () => {
  it("source shows the settled header explanation and locks the enqueued session", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_MANIFEST);
    const source = host.querySelector('section[aria-label="Source file"]');
    assert.ok(source !== null);
    assert.match(source.textContent ?? "", /Chosen by ranking, and changeable/u);
    assert.ok(source.querySelector('[title="This file already became runs."]') !== null);
  });

  it("mapping names the suggested blank column in its Bind control", async () => {
    const [eid, name, ...rest] = FIXTURE_INTAKE_MAPPING.columns;
    assert.ok(eid !== undefined && name !== undefined);
    const host = await mountWorkspace(IntakeSessionWireSchema.parse({
      ...FIXTURE_INTAKE_MAPPING,
      columns: [eid, { ...name, header: "  " }, ...rest],
    }));
    assert.ok(host.querySelector('[aria-label="Bind (blank header)"]') !== null);
  });

  it("validation shows the rejected cell beside the served reason", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_VALIDATED);
    const text = host.textContent ?? "";
    assert.match(text, /raw: 10-4567/u);
    assert.match(text, /is not a UCPath EID \(must be 10xxxxxx, 8 digits\)/u);
  });

  it("manifest shows source row dispositions", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_MANIFEST);
    await openStage(host, "Manifest");
    assert.ok(host.querySelector('table[aria-label="Source row dispositions"]') !== null);
  });

  it("rerun shows changed input hashes for an earlier import", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_RERUN);
    await openStage(host, "Rerun diff");
    assert.ok(host.querySelector('table[aria-label="Changed input hashes"]') !== null);
  });

  it("outcome reports how many rows would run after validation", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_VALIDATED);
    assert.match(host.textContent ?? "", /of \d+ rows would run/u);
  });
});
