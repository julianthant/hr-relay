// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../src/models/intake/wire.js";
import { IntakeCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { FIXTURE_INTAKE_MANIFEST, FIXTURE_INTAKE_VALIDATED } from "../../support/fixtures/dashboard/fixture-intake.js";
import { flush, mountIntakeWorkspace, unmountIntakeWorkspace } from "../../support/helpers/dashboard/intake-workspace.js";

const RESERVED: IntakeSessionWire = { ...FIXTURE_INTAKE_VALIDATED, reservedManifestId: FIXTURE_INTAKE_MANIFEST.intakeManifestId };

afterEach(unmountIntakeWorkspace);

it("acknowledging rejection history cannot enable unresolved rows", async () => {
  const h = await mountIntakeWorkspace(RESERVED);
  assert.equal(h.button("Next").disabled, true);
  await h.tick("I have read");
  assert.equal(h.button("Next").disabled, true);
  await h.step("Start");
  assert.equal(h.button("Start 3 runs").disabled, true);
  assert.match(h.host.textContent ?? "", /4 rejected rows to fix or exclude/u);
});

it("keeps the rejected rows listed so several can be settled before one new check", async () => {
  let served = RESERVED;
  const h = await mountIntakeWorkspace(served, {
    post: async body => {
      const request = IntakeCommandRequestSchema.parse(body);
      const correctedAt = "2026-08-03T17:10:00.000Z";
      served = IntakeSessionWireSchema.parse({
        ...served, state: "mapping", validation: { state: "none" }, expectedVersion: served.expectedVersion + 1,
        corrections: request.type === "correct-intake-row" ? [{ ...request.payload, correctedAt }] : served.corrections,
        exclusions: request.type === "exclude-intake-row" ? [{ ...request.payload, excludedAt: correctedAt }] : served.exclusions,
      });
      return Response.json({ state: "applied", commandId: request.commandId, affectedTargets: [{ family: "intake", intakeSessionId: served.intakeSessionId }] });
    },
    read: async () => Response.json(served),
  });
  const rows = () => [...h.host.querySelectorAll("tbody tr")].map(row => [...row.querySelectorAll("td")].slice(0, 5).map(cell => cell.textContent));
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
  assert.equal(h.button("Start runs").disabled, true);
  assert.match(h.host.textContent ?? "", /Rows not checked/u);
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
