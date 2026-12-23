// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it } from "vitest";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../src/models/intake/wire.js";
import { IntakeCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { FIXTURE_INTAKE_MANIFEST, FIXTURE_INTAKE_VALIDATED } from "../../support/fixtures/dashboard/fixture-intake.js";
import { flush, mountIntakeWorkspace, unmountIntakeWorkspace } from "../../support/helpers/dashboard/intake-workspace.js";

const RESERVED: IntakeSessionWire = { ...FIXTURE_INTAKE_VALIDATED, reservedManifestId: FIXTURE_INTAKE_MANIFEST.intakeManifestId };

const BINDING = FingerprintSchema.parse("a".repeat(64));

afterEach(unmountIntakeWorkspace);

function savingServer(before: IntakeSessionWire) {
  let served = before;
  return {
    post: async (body: unknown) => {
      const request = IntakeCommandRequestSchema.parse(body);
      const savedAt = "2026-08-03T17:10:00.000Z";
      const others = served.corrections.filter(row => request.type !== "correct-intake-row" || row.sourceRow !== request.payload.sourceRow || row.field !== request.payload.field);
      served = IntakeSessionWireSchema.parse({
        ...served, state: "mapping", validation: { state: "none" }, expectedVersion: served.expectedVersion + 1,
        corrections: request.type === "correct-intake-row" ? [...others, { ...request.payload, correctedAt: savedAt }] : served.corrections,
        exclusions: request.type === "exclude-intake-row" ? [...served.exclusions, { ...request.payload, excludedAt: savedAt }] : served.exclusions,
      });
      return Response.json({ state: "applied", commandId: request.commandId, affectedTargets: [{ family: "intake", intakeSessionId: served.intakeSessionId }] });
    },
    read: async () => Response.json(served),
  };
}

function cellReject(sourceRow: number, field: "emplId" | "name", value: string) {
  const { validation } = FIXTURE_INTAKE_VALIDATED;
  assert.ok(validation.state === "validated");
  const cell = validation.rejected.find(reject => reject.kind === "cell-coercion");
  assert.ok(cell !== undefined);
  const id = String(sourceRow * 10 + (field === "name" ? 1 : 0)).padStart(12, "0");
  return { ...cell, sourceRow, field, rejectId: `00000000-0000-4000-8000-${id}`, raw: { ...cell.raw, value } };
}

function rejectedSession(rejected: readonly ReturnType<typeof cellReject>[], rowCount: number): IntakeSessionWire {
  const unresolvedRows = [...new Set(rejected.map(reject => reject.sourceRow))];
  return IntakeSessionWireSchema.parse({
    ...RESERVED, rowCount, validation: { ...RESERVED.validation, rejected, unresolvedRows, validRows: rowCount - unresolvedRows.length },
  });
}

const TWO_IN_ONE_ROW = rejectedSession([cellReject(2, "emplId", "10-4567"), cellReject(2, "name", "?"), cellReject(4, "emplId", "10-9999")], 5);

const rowTexts = (host: HTMLElement) => [...host.querySelectorAll('table[aria-label="Rows"] tbody tr')]
  .map(row => [...row.querySelectorAll("td")].slice(0, 5).map(cell => cell.textContent));

function named(host: HTMLElement, label: string): HTMLButtonElement {
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.getAttribute("aria-label")?.startsWith(label));
  assert.ok(button, `missing ${label}`);
  return button;
}

const settled = () => act(async () => {
  await new Promise(resolve => {
    setTimeout(resolve, 0);
  });
});

async function press(button: HTMLButtonElement): Promise<void> {
  button.focus();
  await flush(() => button.click());
  await settled();
}

async function keepTyping(host: HTMLElement): Promise<void> {
  const keep = host.querySelector<HTMLButtonElement>("[data-confirm-cancel]");
  assert.ok(keep, "no question is open");
  await press(keep);
}

const correctedValue = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[name="intake-corrected-value"]');

it("open rejected rows alone keep Next and Start locked, with no tick to read them", async () => {
  const h = await mountIntakeWorkspace({ ...RESERVED, reviewBinding: BINDING });
  assert.equal(h.host.querySelector('footer [role="checkbox"]') === null, true);
  assert.equal(h.button("Next").disabled, true);
  await h.step("Start");
  await h.tick("I confirm");
  assert.equal(h.button("Start 3 runs").disabled, true);
  await flush(() => h.button("Start 3 runs").click());
  assert.equal(h.calls.length, 0);
  assert.match(h.host.textContent ?? "", /4 rejected rows to fix or exclude/u);
});

it("keeps the rejected rows listed so several can be settled before one new check", async () => {
  const h = await mountIntakeWorkspace(RESERVED, savingServer(RESERVED));
  const rows = () => rowTexts(h.host);
  await flush(() => h.button("Fix").click());
  await h.type("intake-corrected-value", "10873698");
  await flush(() => h.button("Save").click());
  assert.deepEqual(rows()[1], ["3", "Corrected", "Employee ID (EID)", "10873698", ""]);
  await flush(() => h.host.querySelector<HTMLButtonElement>('button[aria-label="Exclude row 1"]')?.click());
  await h.type("intake-exclusion-reason", "Listed twice");
  await flush(() => h.host.querySelector<HTMLButtonElement>('form button[type="submit"]')?.click());
  assert.deepEqual(rows().map(([row, status]) => `${String(row)} ${String(status)}`), ["1 Excluded", "3 Corrected", "5 Rejected", "6 Rejected"]);
  assert.match(h.host.textContent ?? "", /2 rows changed since the last check/u);
  assert.equal(h.button("Check rows").disabled, false);
  assert.equal(h.calls.length, 2);
  await h.step("Start");
  assert.match(h.host.textContent ?? "", /Rows not checked/u);
  assert.equal([...h.host.querySelectorAll("button")].some(button => /^Start (?:\d+ )?runs?$/u.test(button.textContent ?? "")), false);
  await flush(() => h.button("Check rows").click());
  assert.equal(IntakeCommandRequestSchema.parse(h.calls[2]).type, "validate-intake");
});

const close = (host: HTMLElement) => flush(() => host.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click());

it("closes at once when nothing typed would be lost", async () => {
  const h = await mountIntakeWorkspace();
  await flush(() => h.button("Fix").click());
  await close(h.host);
  assert.equal(h.closed, 1);
});

it("keeps a typed fix across steps and asks before closing loses it", async () => {
  const h = await mountIntakeWorkspace();
  await flush(() => h.button("Fix").click());
  await h.type("intake-corrected-value", "10873698");
  await h.step("Columns");
  await h.step("Rows");
  assert.equal(h.host.querySelector<HTMLInputElement>('input[name="intake-corrected-value"]')?.value, "10873698");
  await close(h.host);
  assert.equal(h.closed, 0);
  assert.match(h.host.textContent ?? "", /Discard changes\?What you typed for row 3 will be lost\./u);
  await flush(() => h.button("Discard changes").click());
  assert.equal(h.closed, 1);
});

it("keeps a row Rejected and lists every open cell until each has a correction", async () => {
  const h = await mountIntakeWorkspace(TWO_IN_ONE_ROW, savingServer(TWO_IN_ONE_ROW));
  await flush(() => named(h.host, "Fix row 2, Employee ID").click());
  await h.type("intake-corrected-value", "10873698");
  await flush(() => h.button("Save").click());
  assert.deepEqual(rowTexts(h.host).slice(0, 2), [
    ["2", "Rejected", "Full Name", "?", "Is not a UCPath EID (must be 10xxxxxx, 8 digits) (Employee ID (EID))"],
    ["2", "Corrected", "Employee ID (EID)", "10873698", ""],
  ]);
  await flush(() => named(h.host, "Fix row 2, Full Name").click());
  await h.type("intake-corrected-value", "Morrow, Bea");
  await flush(() => h.button("Save").click());
  assert.deepEqual(rowTexts(h.host).map(([row, status]) => `${String(row)} ${String(status)}`), ["2 Corrected", "2 Corrected", "4 Rejected"]);
});

it("moves focus to the next open row after each save, then to Check rows", async () => {
  const h = await mountIntakeWorkspace(TWO_IN_ONE_ROW, savingServer(TWO_IN_ONE_ROW));
  const focused = () => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent;
  await press(named(h.host, "Fix row 4"));
  await h.type("intake-corrected-value", "10101010");
  await press(h.button("Save"));
  assert.equal(focused(), "Fix row 2, Employee ID (EID)");
  await press(named(h.host, "Exclude row 2"));
  await h.type("intake-exclusion-reason", "Listed twice");
  const exclude = h.host.querySelector<HTMLButtonElement>('form button[type="submit"]');
  assert.ok(exclude);
  await press(exclude);
  assert.equal(focused(), "Check rows");
});

it("starts Fix with the present value and counts only a change as typed text", async () => {
  const h = await mountIntakeWorkspace();
  await flush(() => h.button("Fix").click());
  assert.equal(correctedValue(h.host)?.value, "10-4567");
  assert.equal(h.button("Save").disabled, true);
  await h.type("intake-corrected-value", "10873698");
  assert.equal(h.button("Save").disabled, false);
});

it("closes the editor when an already corrected cell is corrected again", async () => {
  const h = await mountIntakeWorkspace(RESERVED, savingServer(RESERVED));
  for (const value of ["10873698", "10101010"]) {
    await flush(() => named(h.host, "Fix row 3").click());
    await h.type("intake-corrected-value", value);
    await flush(() => h.button("Save").click());
    assert.equal(correctedValue(h.host) === null, true);
  }
  assert.equal(h.calls.length, 2);
});

it("asks before another row's Fix or Exclude discards typed text", async () => {
  const h = await mountIntakeWorkspace(TWO_IN_ONE_ROW);
  await press(named(h.host, "Fix row 2, Employee ID"));
  await h.type("intake-corrected-value", "10873698");
  await press(named(h.host, "Exclude row 4"));
  assert.match(h.host.textContent ?? "", /Discard changes\?What you typed for row 2 will be lost\./u);
  await keepTyping(h.host);
  assert.equal(correctedValue(h.host)?.value, "10873698");
  assert.equal(document.activeElement === correctedValue(h.host), true);
  await press(named(h.host, "Fix row 4"));
  await press(h.button("Discard changes"));
  assert.equal(h.host.querySelector("form")?.getAttribute("aria-label"), "Correct row 4 · Employee ID (EID)");
  assert.equal(correctedValue(h.host)?.value, "10-9999");
  assert.equal(document.activeElement === correctedValue(h.host), true);
  assert.equal(h.closed, 0);
});

it("opens each page of rows at its top", async () => {
  const many = rejectedSession(Array.from({ length: 120 }, (_, index) => cellReject(index + 1, "emplId", "10-4567")), 120);
  const h = await mountIntakeWorkspace(many);
  const list = () => {
    const scroller = h.host.querySelector('table[aria-label="Rows"]')?.parentElement;
    assert.ok(scroller);
    return scroller;
  };
  list().scrollTop = 900;
  await flush(() => h.host.querySelector<HTMLButtonElement>('[aria-label="Rows pages"] button:last-child')?.click());
  assert.match(h.host.textContent ?? "", /51–100 of 120/u);
  assert.equal(list().scrollTop, 0);
});

it("asks before Check rows discards a cell that is being corrected again", async () => {
  const h = await mountIntakeWorkspace(RESERVED, savingServer(RESERVED));
  await press(named(h.host, "Fix row 3"));
  await h.type("intake-corrected-value", "10101010");
  await press(h.button("Save"));
  await press(named(h.host, "Fix row 3"));
  await h.type("intake-corrected-value", "10873698");
  await press(h.button("Check rows"));
  assert.match(h.host.textContent ?? "", /Discard changes\?What you typed for row 3 will be lost\./u);
  assert.equal(h.calls.length, 1);
  await keepTyping(h.host);
  assert.equal(correctedValue(h.host)?.value, "10873698");
  assert.equal(h.calls.length, 1);
  await press(h.button("Check rows"));
  await press(h.button("Discard changes"));
  assert.deepEqual(h.calls.map(call => IntakeCommandRequestSchema.parse(call).type), ["correct-intake-row", "validate-intake"]);
  assert.equal(correctedValue(h.host) === null, true);
});

it.each(["Check rows again", "Use Employee Name for Full Name"])("asks before %s discards a first correction", async label => {
  const before = { ...RESERVED, bindings: RESERVED.bindings.filter(binding => binding.targetFieldId === "emplId") };
  const h = await mountIntakeWorkspace(before);
  const command = () => [...h.host.querySelectorAll("button")].find(button => button.textContent === label || button.getAttribute("aria-label") === label);
  await press(named(h.host, "Fix row 3"));
  await h.type("intake-corrected-value", "10873698");
  if (label.startsWith("Use")) await h.step("Columns");
  const button = command();
  assert.ok(button, `missing ${label}`);
  await press(button);
  assert.equal(h.calls.length, 0);
  await keepTyping(h.host);
  await h.step("Rows");
  assert.equal(correctedValue(h.host)?.value, "10873698");
  if (label.startsWith("Use")) await h.step("Columns");
  await press(command() ?? button);
  await press(h.button("Discard changes"));
  assert.deepEqual(h.calls.map(call => IntakeCommandRequestSchema.parse(call).type), [label.startsWith("Use") ? "confirm-intake-mapping" : "validate-intake"]);
});

it("keeps every cell of a row on one page and counts rows in the pager", async () => {
  const cells = Array.from({ length: 60 }, (_, index) => [cellReject(index + 1, "emplId", "10-4567"), cellReject(index + 1, "name", "?")]).flat();
  const h = await mountIntakeWorkspace(rejectedSession(cells, 60));
  assert.match(h.host.textContent ?? "", /1–50 of 60/u);
  assert.equal(rowTexts(h.host).length, 100);
  await flush(() => h.host.querySelector<HTMLButtonElement>('[aria-label="Rows pages"] button:last-child')?.click());
  assert.match(h.host.textContent ?? "", /51–60 of 60/u);
  assert.deepEqual(rowTexts(h.host).slice(0, 2).map(texts => texts.slice(0, 3)), [["51", "Rejected", "Employee ID (EID)"], ["51", "Rejected", "Full Name"]]);
});

const escape = (host: HTMLElement) => flush(() => {
  host.querySelector('[role="dialog"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
});

it("closes on Escape from Columns while an untouched editor is open on Rows", async () => {
  const h = await mountIntakeWorkspace();
  await flush(() => h.button("Fix").click());
  await h.step("Columns");
  await escape(h.host);
  assert.equal(h.closed, 1);
});

it("asks before closing while a typed fix is still being saved", async () => {
  const h = await mountIntakeWorkspace(RESERVED, { post: () => new Promise<Response>(() => undefined) });
  await flush(() => h.button("Fix").click());
  await h.type("intake-corrected-value", "10873698");
  await flush(() => h.button("Save").click());
  assert.equal(h.calls.length, 1);
  await close(h.host);
  assert.equal(h.closed, 0);
  assert.match(h.host.textContent ?? "", /Discard changes\?/u);
});

it("asks before the footer's Close discards typed text on an older session", async () => {
  const h = await mountIntakeWorkspace({ ...FIXTURE_INTAKE_VALIDATED, reservedManifestId: undefined });
  await flush(() => h.button("Fix").click());
  await h.type("intake-corrected-value", "10873698");
  await h.step("Start");
  await flush(() => h.button("Close").click());
  assert.equal(h.closed, 0);
  assert.match(h.host.textContent ?? "", /Discard changes\?/u);
});
