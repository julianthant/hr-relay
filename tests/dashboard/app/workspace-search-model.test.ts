// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useWorkspaceSearch } from "../../../src/dashboard/app/workspace-search-model.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";

type Input = Parameters<typeof useWorkspaceSearch>[0];

const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: () => new Promise<never>(() => undefined) });
const epoch = {}, workflows: Input["catalog"]["workflows"] = [];
const labelOf = (id: string) => id;

function inputWith(queueRows: Input["rows"]["queueRows"], search: boolean): Input {
  return {
    commandScope: { client, epoch }, catalog: { harness: undefined, workflows }, dayView: { today: "2026-08-03", day: "2026-08-03", problem: undefined },
    rows: { queueRows }, route: { start: false, view: { search } }, labelOf,
  } as unknown as Input;
}

afterEach(() => vi.unstubAllGlobals());

it("hands on the same search data while the search is closed and the Queue changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const seen: ReturnType<typeof useWorkspaceSearch>[] = [];
  const Probe = ({ input }: { input: Input }) => {
    seen.push(useWorkspaceSearch(input));
    return null;
  };
  const root = createRoot(document.createElement("div"));
  const render = (input: Input) => act(async () => root.render(createElement(Probe, { input })));
  const [row] = FIXTURE_DAY_WIRE.queueSurfaces;
  await render(inputWith([row], false));
  await render(inputWith([{ ...row }], false));
  expect(new Set(seen).size).toBe(1);
  await render(inputWith([{ ...row }], true));
  expect(new Set(seen).size).toBeGreaterThan(1);
  await act(async () => root.unmount());
});
