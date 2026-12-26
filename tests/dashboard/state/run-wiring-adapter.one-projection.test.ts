// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { beforeEach, it, vi } from "vitest";
import { RUN, clientFor, detail, longPage, selection } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { bound, commandBindingFixture, serveRows, unreadable } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { mountRunWiring } from "../../support/helpers/dashboard/run-wiring-harness.js";

const work = vi.hoisted(() => ({ projections: 0, checks: 0 }));
vi.mock("../../../src/dashboard/state/run-log-projection.js", async importOriginal => {
  const original = await importOriginal<typeof import("../../../src/dashboard/state/run-log-projection.js")>();
  return { ...original, projectRunLogs: (...input: Parameters<typeof original.projectRunLogs>) => {
    work.projections++;
    return original.projectRunLogs(...input);
  } };
});
vi.mock("../../../src/dashboard/state/run-log-identity.js", async importOriginal => {
  const original = await importOriginal<typeof import("../../../src/dashboard/state/run-log-identity.js")>();
  return { ...original, validateRunLogSnapshot: (...input: Parameters<typeof original.validateRunLogSnapshot>) => {
    work.checks++;
    return original.validateRunLogSnapshot(...input);
  } };
});
beforeEach(() => {
  work.projections = 0;
  work.checks = 0;
});

const mount = mountRunWiring();
const serving = (length: number) => clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: longPage(length) } : detail());

it("checks and projects each streamed panel once", async () => {
  const { binding } = commandBindingFixture();
  const { client } = unreadable();
  const { rows } = binding.authority.dayState;
  const selected = selection();
  await serveRows(rows, serving(3), RUN);
  const root = await mount(bound(client, binding, selected));
  assert.match(document.body.textContent ?? "", /Entry 2/u);
  assert.deepEqual(work, { projections: 1, checks: 1 });

  await act(async () => { await serveRows(rows, serving(4), RUN); });
  assert.match(document.body.textContent ?? "", /Entry 3/u);
  assert.deepEqual(work, { projections: 2, checks: 2 });

  await act(async () => root.render(bound(client, binding, { ...selected })));
  assert.deepEqual(work, { projections: 2, checks: 2 });
});
