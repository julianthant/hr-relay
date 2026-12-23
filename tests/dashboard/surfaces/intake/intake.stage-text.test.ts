// @vitest-environment jsdom

import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { intakeReadinessBlockers } from "../../../../src/dashboard/surfaces/intake/intake-review-model.js";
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
  return document.body;
}

async function openStage(host: HTMLElement, name: string): Promise<void> {
  const tab = [...host.querySelectorAll('[aria-label="Intake steps"] button')].find((node) => node.textContent?.endsWith(name));
  assert.ok(tab instanceof HTMLButtonElement, `missing ${name} tab`);
  await act(async () => {
    tab.click();
  });
  assert.equal(tab.closest("li")?.getAttribute("aria-current"), "step");
}

function withUnresolvedRow(session: IntakeSessionWire): IntakeSessionWire {
  assert.ok(session.validation.state === "validated");
  return { ...session, validation: { ...session.validation, unresolvedRows: session.validation.unresolvedRows.slice(0, 1) } };
}

const rowsOf = (host: HTMLElement) => [...host.querySelectorAll('table[aria-label="Rows"] tbody tr')]
  .map(row => [...row.querySelectorAll("td")].slice(0, 5).map(cell => cell.textContent));

const IDENTIFIERS = [
  FIXTURE_INTAKE_MANIFEST.artifact.id,
  FIXTURE_INTAKE_MANIFEST.artifact.sha256,
  FIXTURE_INTAKE_MANIFEST.headerFingerprint,
  FIXTURE_INTAKE_MANIFEST.intakeManifestId,
  FIXTURE_INTAKE_MANIFEST.manifest?.validRows[0]?.itemId,
].map(value => String(value).slice(0, 8));

describe("Intake renders each step through the workspace", () => {
  it("names the file, its workflow and its rows in the header", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_MANIFEST);
    assert.equal(host.querySelector("h2")?.textContent, "Spreadsheet intake");
    assert.match(host.textContent ?? "", /Fixture workflow · cohort-7-onboarding\.csv · 7 rows/u);
  });

  it("locks the header row of an enqueued session", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_MANIFEST);
    await openStage(host, "Columns");
    const layout = host.querySelector('section[aria-label="File layout"]');
    assert.ok(layout !== null);
    assert.ok(layout.querySelector('[title="This file already became runs."]') !== null);
  });

  it("columns names the column and field of a suggestion", async () => {
    const [eid, name, ...rest] = FIXTURE_INTAKE_MAPPING.columns;
    assert.ok(eid !== undefined && name !== undefined);
    const host = await mountWorkspace(IntakeSessionWireSchema.parse({
      ...FIXTURE_INTAKE_MAPPING,
      columns: [eid, { ...name, header: "  " }, ...rest],
    }));
    const field = FIXTURE_INTAKE_MAPPING.targets.find(target => target.targetFieldId === "name")?.label;
    assert.ok(field !== undefined && host.querySelector(`[aria-label="Use (blank header) for ${field}"]`) !== null);
  });

  it("rows shows each rejected row with its field, value and reason", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_VALIDATED);
    assert.deepEqual(rowsOf(host), [
      ["1", "Rejected", "", "", "Same person as row 5"],
      ["3", "Rejected", "Employee ID (EID)", "10-4567", "Is not a UCPath EID (must be 10xxxxxx, 8 digits)"],
      ["5", "Rejected", "", "", "Same person as row 1"],
      ["6", "Rejected", "", "", "Invalid input"],
    ]);
  });

  it("start repeats the earlier import by date and lists the rows that differ", async () => {
    const host = await mountWorkspace(FIXTURE_INTAKE_RERUN);
    await openStage(host, "Start");
    assert.match(host.textContent ?? "", /Earlier import, Aug 3/u);
    assert.match(host.textContent ?? "", /1 new · 1 changed · 1 not in this file · 1 unchanged/u);
    const rows = [...host.querySelectorAll('table[aria-label="Rows that differ from the earlier import"] tbody tr')];
    assert.deepEqual(rows.map(row => [...row.querySelectorAll("td")].map(cell => cell.textContent)), [
      ["2", "New", "10101010 · Morrow, Bea"],
      ["7", "Changed", "Full Name: Okonkwo, A. changed to Okonkwo, Amara"],
      ["4", "Not in this file", "10554120 · Ramirez, Sofia"],
    ]);
    assert.equal(rows[1]?.querySelector("del")?.textContent, "Okonkwo, A.");
  });

  it("start warns that an unchanged file repeats runs", async () => {
    const { rerun } = FIXTURE_INTAKE_RERUN;
    assert.ok(rerun !== undefined);
    const host = await mountWorkspace({ ...FIXTURE_INTAKE_RERUN, rerun: { ...rerun, diff: { kind: "same-plan" } } });
    await openStage(host, "Start");
    assert.match(host.textContent ?? "", /These rows already ran\. Starting repeats them\./u);
  });

  it("start says that the rows were not compared, until runs start", async () => {
    const host = await mountWorkspace({ ...FIXTURE_INTAKE_VALIDATED, reservedManifestId: FIXTURE_INTAKE_MANIFEST.intakeManifestId });
    await openStage(host, "Start");
    assert.equal((host.textContent ?? "").split("Not compared with earlier imports.").length, 2);
    assert.doesNotMatch(host.textContent ?? "", /No earlier/u);
  });

  it.each([
    ["Columns", "before the check", FIXTURE_INTAKE_MAPPING, "23 required fields have no matched column"],
    ["Start", "before the check", FIXTURE_INTAKE_MAPPING, "23 required fields have no matched column. Match them in Columns."],
    ["Start", "after the check", FIXTURE_INTAKE_VALIDATED, "24 things to fix in Columns and Rows"],
  ] as const)("%s counts many blockers in one line %s", async (step, _when, before, line) => {
    const [target] = before.targets;
    assert.ok(target !== undefined);
    const targets = Array.from({ length: 24 }, (_, index) => ({ ...target, required: true, targetFieldId: `field${String(index)}`, label: `Field ${String(index)}` }));
    const bindings = before.bindings.slice(0, 1).map(binding => ({ ...binding, targetFieldId: "field0" }));
    const host = await mountWorkspace(IntakeSessionWireSchema.parse({ ...before, reservedManifestId: FIXTURE_INTAKE_MANIFEST.intakeManifestId, targets, bindings, suggestions: [] }));
    await openStage(host, step);
    assert.equal(host.querySelector("footer > span")?.textContent, line);
  });

  it("start says that a session without a reserved plan cannot start runs", async () => {
    const host = await mountWorkspace({ ...FIXTURE_INTAKE_VALIDATED, reservedManifestId: undefined });
    await openStage(host, "Start");
    assert.match(host.textContent ?? "", /This older session cannot start runs/u);
    assert.doesNotMatch(host.textContent ?? "", /Start \d+ runs?/u);
  });

  it("start states each blocker once before the rows are checked", async () => {
    const session = { ...FIXTURE_INTAKE_MAPPING, reservedManifestId: FIXTURE_INTAKE_MANIFEST.intakeManifestId };
    const host = await mountWorkspace(session);
    await openStage(host, "Start");
    const blockers = intakeReadinessBlockers(session);
    const text = (host.textContent ?? "").toLowerCase();
    assert.ok(blockers.length > 0);
    assert.deepEqual(blockers.map(blocker => text.split(blocker.toLowerCase()).length - 1), blockers.map(() => 1));
  });

  it.each(["Columns", "Rows", "Start"])("shows no internal identifier on %s", async stage => {
    const host = await mountWorkspace(FIXTURE_INTAKE_MANIFEST);
    await openStage(host, stage);
    assert.equal(IDENTIFIERS.length, 5);
    for (const identifier of IDENTIFIERS) assert.ok(!host.outerHTML.includes(identifier), identifier);
  });

  it("uses the singular for one rejected row left", async () => {
    const host = await mountWorkspace({ ...withUnresolvedRow(FIXTURE_INTAKE_VALIDATED), reservedManifestId: FIXTURE_INTAKE_MANIFEST.intakeManifestId });
    await openStage(host, "Start");
    assert.match(host.textContent ?? "", /1 rejected row to fix or exclude/u);
  });
});
