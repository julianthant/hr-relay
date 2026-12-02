// @vitest-environment jsdom

import assert from "node:assert/strict";
import { act,createElement } from "react";
import { createRoot,type Root } from "react-dom/client";
import { afterEach,describe,it } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { IntakeWorkspace } from "../../../../src/dashboard/surfaces/intake/intake.js";
import { IntakeSessionWireSchema,type IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import { FIXTURE_INTAKE_IDS,FIXTURE_INTAKE_SESSIONS } from "../../../support/fixtures/dashboard/fixture-intake.js";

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

/** Renders the workspace on one served session and returns what the operator reads. */
async function readWorkspace(session: IntakeSessionWire): Promise<string> {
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
  return document.body.textContent ?? "";
}

const session = (id: string): IntakeSessionWire => {
  const found = FIXTURE_INTAKE_SESSIONS[id];
  assert.ok(found !== undefined, `no fixture session ${id}`);
  return found;
};

const withSession = (id: string, change: Record<string, unknown>): IntakeSessionWire =>
  IntakeSessionWireSchema.parse({ ...session(id), ...change });

/** A locked picker carries its reason as the value's title. */
const lockReasons = (): string =>
  [...new Set([...document.querySelectorAll("span[title]")].map((node) => node.getAttribute("title")))].join("|");

const PRESELECTED = "Chosen by ranking, and changeable — every column below is read relative to it.";
const OPERATOR_CHOSE = "You chose this row; every column below is read relative to it.";

describe("Intake's operator text, per stage", () => {
  it("mapping: an unlocked session reads the ranked-header sentence and column labels, with no lock reason", async () => {
    const text = await readWorkspace(session(FIXTURE_INTAKE_IDS.mapping));
    assert.match(text, new RegExp(PRESELECTED, "u"));
    assert.match(text, /UCPath ID.*Employee Name/u);
    assert.doesNotMatch(text, /already became runs|was discarded|Waiting for the last change/u);
  });

  it("mapping: a repeated header reads its ordinal and a blank header reads its placeholder", async () => {
    const [eid, name, ...rest] = session(FIXTURE_INTAKE_IDS.mapping).columns;
    assert.ok(eid !== undefined && name !== undefined);
    const text = await readWorkspace(withSession(FIXTURE_INTAKE_IDS.mapping, {
      columns: [{ ...eid, occurrence: 2 }, { ...name, header: "  " }, ...rest],
    }));
    assert.match(text, /UCPath ID \(#2\)/u);
    assert.ok(document.querySelector('[aria-label="Bind (blank header)"]') !== null, "the suggestion names the blank-header column");
  });

  it("validation: the rejected rows read their raw cell text", async () => {
    const text = await readWorkspace(session(FIXTURE_INTAKE_IDS.validated));
    assert.match(text, /raw: 10-4567/u);
    assert.match(text, /is not a UCPath EID \(must be 10xxxxxx, 8 digits\)/u);
    assert.match(text, new RegExp(PRESELECTED, "u"));
  });

  it("validation: redacted, transformed and structured raw cells read as the redaction names them", async () => {
    const validated = session(FIXTURE_INTAKE_IDS.validated);
    assert.equal(validated.validation.state, "validated");
    const rejected = validated.validation.state === "validated" ? validated.validation.rejected : [];
    const cell = rejected.find((reject) => reject.kind === "cell-coercion");
    assert.ok(cell !== undefined && cell.kind === "cell-coercion");
    const swap = async (raw: unknown): Promise<string> => {
      await act(async () => {
        mounted?.unmount();
      });
      mounted = undefined;
      document.body.replaceChildren();
      return readWorkspace(withSession(FIXTURE_INTAKE_IDS.validated, {
        validation: { ...validated.validation, rejected: rejected.map((reject) => reject === cell ? { ...cell, raw } : reject) },
      }));
    };
    const { classification } = cell.raw;
    assert.match(await swap({ state: "redacted", classification, transform: "drop" }), new RegExp(`raw: withheld \\(${classification}\\)`, "u"));
    assert.match(await swap({ state: "transformed", classification, transform: "last4", value: "4567" }), /raw: 4567 \(last4\)/u);
    assert.match(await swap({ state: "allowed", classification, transform: "allow", value: { a: 1 } }), /raw: \(a structured value\)/u);
  });

  it("manifest: an enqueued session locks the pickers with its reason", async () => {
    const text = await readWorkspace(session(FIXTURE_INTAKE_IDS.manifest));
    assert.equal(lockReasons(), "This file already became runs.");
    assert.match(text, new RegExp(PRESELECTED, "u"));
  });

  it("rerun: the stage still reads the header sentence, and a discarded session reads its own lock", async () => {
    assert.match(await readWorkspace(session(FIXTURE_INTAKE_IDS.rerun)), new RegExp(PRESELECTED, "u"));
    await act(async () => {
      mounted?.unmount();
    });
    mounted = undefined;
    document.body.replaceChildren();
    await readWorkspace(withSession(FIXTURE_INTAKE_IDS.rerun, { state: "discarded" }));
    assert.equal(lockReasons(), "This session was discarded.");
  });

  it("header reason: each unsettled discovery reason and a chosen row read their own sentence", async () => {
    const unsettled = { headerRowIndex: null, headerFingerprint: null, bindings: [], validation: { state: "none" } };
    const cases: readonly [Record<string, unknown>, string][] = [
      [{ ...unsettled, headerDiscoveryReason: "no-rows" }, "This sheet has no non-empty row to read headers from."],
      [{ ...unsettled, headerDiscoveryReason: "ambiguous-candidates" }, "Two rows rank the same, so nothing was chosen for you — pick the header row."],
      [{ ...unsettled, headerDiscoveryReason: "no-confident-candidate" }, "No row was confidently a header, so nothing was chosen for you — pick one."],
      [{ headerDiscoveryReason: "no-confident-candidate" }, OPERATOR_CHOSE],
    ];
    for (const [change, sentence] of cases) {
      await act(async () => {
        mounted?.unmount();
      });
      mounted = undefined;
      document.body.replaceChildren();
      assert.match(await readWorkspace(withSession(FIXTURE_INTAKE_IDS.mapping, change)), new RegExp(sentence, "u"));
    }
  });
});
