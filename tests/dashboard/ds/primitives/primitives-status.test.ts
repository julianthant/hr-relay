import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { StatusPill } from "../../../../src/dashboard/ds/primitives/primitives-status.js";
import { DS_STATUS, DS_STATUS_ORDER } from "../../../../src/dashboard/ds/primitives/status-model.js";

const html = (node: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(node);

describe("StatusPill", () => {
  it("tints the cancelled pill neutral instead of filling it", () => {
    assert.equal(DS_STATUS.cancelled.tier, "tinted");
    const out = html(createElement(StatusPill, { status: "cancelled" }));
    assert.match(out, /--ds-status-cancelled-bg/u);
    assert.doesNotMatch(out, /cancelled-solid/u);
  });

  it.each(DS_STATUS_ORDER)("draws %s with a fill and no frame", (status) => {
    const tokens = readFileSync(resolve(import.meta.dirname, "../../../../src/dashboard/ds/theme/tokens.css"), "utf8");
    const { chip } = DS_STATUS[status];
    assert.match(chip, /bg-\[var\(--ds-/u);
    const edge = /border-\[color:var\((--[a-z-]+)\)\]/u.exec(chip)?.[1];
    if (edge === undefined) {
      assert.match(chip, /border-transparent/u);
      return;
    }
    assert.ok(tokens.includes(`  ${edge}: transparent;`), `${status} has a frame in ${edge}`);
  });
});

