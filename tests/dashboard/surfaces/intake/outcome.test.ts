// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { mountIntakeWorkspace, unmountIntakeWorkspace } from "../../../support/helpers/dashboard/intake-workspace.js";

const flags = vi.hoisted(() => ({ pending: null as string | null, readFailed: false, reloading: false }));

vi.mock("../../../../src/dashboard/state/intake-wiring-adapter.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/dashboard/state/intake-wiring-adapter.js")>();
  return {
    useIntakeWiringAdapter: (...args: Parameters<typeof actual.useIntakeWiringAdapter>): ReturnType<typeof actual.useIntakeWiringAdapter> => {
      const wiring = actual.useIntakeWiringAdapter(...args);
      if (wiring.session === undefined) return wiring;
      return {
        ...wiring,
        pending: flags.pending,
        reloading: flags.reloading,
        resource: flags.readFailed
          ? { state: "failed", message: "Synthetic read failure", cause: new Error("Synthetic read failure"), retained: wiring.session }
          : wiring.resource,
      };
    },
  };
});

afterEach(unmountIntakeWorkspace);

it("announces pending commands before failed reads and failed reads before reloads", async () => {
  const h = await mountIntakeWorkspace();
  const statusText = async (pending: string | null, readFailed: boolean, reloading: boolean) => {
    Object.assign(flags, { pending, readFailed, reloading });
    await h.render();
    const status = h.host.querySelector('[data-intake-status] [role="status"]');
    assert.ok(status);
    return status.querySelector("span")?.textContent;
  };

  assert.equal(await statusText("validate", true, true), "Waiting for Relay to answer…");
  assert.equal(await statusText(null, true, true), "Could not read the latest session.");
  assert.equal(await statusText(null, false, true), "Reading the latest session…");
  assert.equal(await statusText(null, false, false), undefined);
});
