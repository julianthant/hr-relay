// @vitest-environment jsdom

import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { intakeReadinessBlockers } from "../../../../src/dashboard/surfaces/intake/intake-model.js";
import { IntakeWorkspace } from "../../../../src/dashboard/surfaces/intake/intake.js";
import { MappingGrid } from "../../../../src/dashboard/surfaces/intake/mapping.js";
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

function withUnresolvedRow(session: IntakeSessionWire): IntakeSessionWire {
  assert.ok(session.validation.state === "validated");
  return { ...session, validation: { ...session.validation, unresolvedRows: session.validation.unresolvedRows.slice(0, 1) } };
}

describe("Intake renders each stage through the workspace", () => {
  it("source shows the settled header explanation and locks the enqueued session", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_MANIFEST);
    const source = host.querySelector('section[aria-label="Source file"]');
    assert.ok(source !== null);
    assert.match(source.textContent ?? "", /Chosen by ranking, and changeable/u);
    assert.ok(source.querySelector('[title="This file already became runs."]') !== null);
  });

  it("mapping names the visible action, column and field of a suggestion", async () => {
    const [eid, name, ...rest] = FIXTURE_INTAKE_MAPPING.columns;
    assert.ok(eid !== undefined && name !== undefined);
    const host = await mountWorkspace(IntakeSessionWireSchema.parse({
      ...FIXTURE_INTAKE_MAPPING,
      columns: [eid, { ...name, header: "  " }, ...rest],
    }));
    const field = FIXTURE_INTAKE_MAPPING.targets.find(target => target.targetFieldId === "name")?.label;
    assert.ok(field !== undefined && host.querySelector(`[aria-label="Use it: (blank header) for ${field}"]`) !== null);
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

  it("outcome states each blocker once before validation", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_MAPPING);
    const blockers = intakeReadinessBlockers(FIXTURE_INTAKE_MAPPING);
    assert.ok(blockers.length > 0);
    assert.deepEqual(blockers.map(blocker => (host.textContent ?? "").split(blocker).length - 1), blockers.map(() => 1));
  });

  it("validation names a rejected field by its operator label", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_VALIDATED);
    const target = FIXTURE_INTAKE_VALIDATED.targets.find(entry => entry.targetFieldId === "emplId");
    assert.ok(target !== undefined);
    const row = [...host.querySelectorAll('table[aria-label="Rejected rows"] tbody tr')].find(node => node.textContent?.includes("raw: 10-4567"));
    const field = row?.querySelectorAll("td")[2]?.textContent ?? "";
    assert.ok(field.startsWith(target.label), field);
    assert.doesNotMatch(field, /emplId/u);
  });

  it.each([
    ["source columns", { ...FIXTURE_INTAKE_MAPPING, columns: FIXTURE_INTAKE_MAPPING.columns.slice(0, 1) }, undefined, /1 column(?!s)/u],
    ["outcome rows", { ...FIXTURE_INTAKE_VALIDATED, rowCount: 1 }, undefined, /of 1 row would run/u],
    ["unresolved rows", withUnresolvedRow(FIXTURE_INTAKE_VALIDATED), undefined, /1 unresolved source row(?!s)/u],
    ["changed axes", FIXTURE_INTAKE_RERUN, "Rerun diff", /1 changed axis/u],
  ] as const)("uses the singular for one of the %s", async (_name, session, stage, expected) => {
    const host = await mountWorkspace(session);
    if (stage !== undefined) await openStage(host, stage);
    assert.match(host.textContent ?? "", expected);
  });

  it("mapping shows progress only on the suggestion that was pressed", async () => {
    const [suggestion] = FIXTURE_INTAKE_MAPPING.suggestions.filter(entry => entry.targetFieldId === "name");
    const other = FIXTURE_INTAKE_MAPPING.columns.find(column => column.sourceColumnId !== suggestion.sourceColumnId);
    assert.ok(other !== undefined);
    const session = { ...FIXTURE_INTAKE_MAPPING, bindings: [], suggestions: [suggestion, { ...suggestion, sourceColumnId: other.sourceColumnId }] };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    mounted = root;
    const show = (pending: string | null) => act(async () => {
      root.render(createElement(MappingGrid, { session, busy: pending !== null, pending, onConfirm: () => undefined }));
    });
    const suggested = () => [...host.querySelectorAll<HTMLButtonElement>('button[aria-label*="Use it"], button[aria-label^="Bind "]')];
    await show(null);
    assert.equal(suggested().length, 2);
    await act(async () => { suggested()[1].click(); });
    await show("bind:name");
    assert.deepEqual(suggested().map(button => button.getAttribute("aria-busy")), [null, "true"]);
  });
});
