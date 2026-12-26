import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { StatusPill } from "../../../../src/dashboard/ds/primitives/primitives-status.js";
import { DS_STATUS, DS_STATUS_ORDER } from "../../../../src/dashboard/ds/primitives/status-model.js";

const html = (node: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(node);

describe("StatusPill", () => {
  it("shows a neutral ring for cancellation", () => {
    assert.equal(DS_STATUS.cancelled.tier, "tinted");
    const out = html(createElement(StatusPill, { status: "cancelled" }));
    assert.match(out, /border-2 bg-transparent border-\[color:var\(--ds-status-cancelled-mark\)\]/u);
    assert.doesNotMatch(out, /cancelled-solid/u);
  });

  it.each(DS_STATUS_ORDER)("draws %s as one dot and its plain label without a frame or fill", status => {
    const out = html(createElement(StatusPill, { status }));
    const spec = DS_STATUS[status];
    assert.ok(out.includes(spec.tier === "solid" ? spec.dot : spec.dotBorder));
    assert.ok(out.includes(`>${spec.label}</span>`));
    assert.match(out, /aria-hidden="true"[^>]*><span role="img"/u);
    assert.doesNotMatch(out, /^<span[^>]*(?:border|bg-)|<svg/u);
  });
});
