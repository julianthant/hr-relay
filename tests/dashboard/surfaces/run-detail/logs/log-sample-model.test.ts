// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ComponentProps } from "react";
import { it } from "vitest";
import { useFailedRefresh } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-model.js";
import { mountRunWiring } from "../../../../support/helpers/dashboard/run-wiring-harness.js";

type Resource = Parameters<typeof useFailedRefresh>[1];

const mount = mountRunWiring();
const snapshot = {} as NonNullable<Resource["snapshot"]>;

function Probe({ runId, state }: { runId: string; state: Resource["state"] }) {
  return createElement("output", null, String(useFailedRefresh(runId, { state, snapshot })));
}

it("keeps saying a refresh failed until the next good read of the same run", async () => {
  const at = (runId: string, state: Resource["state"]) => createElement(Probe, { runId, state } satisfies ComponentProps<typeof Probe>);
  const root = await mount(at("first", "loading"));
  const said = [document.querySelector("output")?.textContent];
  for (const [runId, state] of [["first", "failed"], ["first", "loading"], ["first", "loaded"], ["first", "loading"], ["first", "failed"], ["second", "loading"], ["first", "loading"]] as const) {
    await act(async () => root.render(at(runId, state)));
    said.push(document.querySelector("output")?.textContent);
  }
  assert.deepEqual(said, ["false", "true", "true", "false", "false", "true", "false", "false"]);
});

it("shows a newer read again while the run is still ahead of it", async () => {
  const fresh = {} as NonNullable<Resource["snapshot"]>;
  const seen: boolean[] = [];
  function Fresh({ state, read }: { state: Resource["state"]; read: Resource["snapshot"] }) {
    seen.push(useFailedRefresh("first", { state, snapshot: read }));
    return null;
  }
  const root = await mount(createElement(Fresh, { state: "failed", read: snapshot }));
  await act(async () => root.render(createElement(Fresh, { state: "loading", read: snapshot })));
  assert.equal(seen.at(-1), true);
  await act(async () => root.render(createElement(Fresh, { state: "loading", read: fresh })));
  assert.equal(seen.at(-1), false);
});
