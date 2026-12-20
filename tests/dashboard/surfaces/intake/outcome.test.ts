import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { it } from "vitest";
import { IntakeCommandStatus } from "../../../../src/dashboard/surfaces/intake/outcome.js";

it("announces pending commands before failed reads and failed reads before reloads", () => {
  const statusText = (pending: string | null, readFailed: boolean, reloading: boolean) => {
    const markup = renderToStaticMarkup(createElement(IntakeCommandStatus, {
      problem: null, pending, readFailed, reloading, checkPending: false, onCheck: undefined, onReload: () => undefined,
    }));
    const status = markup.match(/role="status"[^>]*>(?:<span>([^<]*)<\/span>)?<\/span>/u);
    assert.ok(status);
    return status[1];
  };

  assert.equal(statusText("validate", true, true), "Waiting for Relay to answer…");
  assert.equal(statusText(null, true, true), "Could not read the latest session.");
  assert.equal(statusText(null, false, true), "Reading the latest session…");
  assert.equal(statusText(null, false, false), undefined);
});
