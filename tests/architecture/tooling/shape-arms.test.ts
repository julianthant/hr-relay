import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { hasGenericFileName, valueExportExcess } from "./helpers/shape-arms.js";

const values = Array.from({ length: 14 }, (_, index) => `export const value${index} = ${index};`).join("\n");
const types = `
  export type Result = string;
  export interface Options {}
  export type { Other } from "./other.js";
  export type * from "./other.js";
`;
const atLimit = `${values}${types}
  export { next, type NextOptions } from "./next.js";
`;
const overLimit = `${atLimit}export function extra() {}\n`;

describe("shape arms", () => {
  it("counts value names and skips type-only exports at the limit", () => {
    assert.equal(valueExportExcess("src/example.ts", atLimit), 0);
    assert.equal(valueExportExcess("src/example.ts", overLimit), 1);
    assert.equal(valueExportExcess("src/example.ts", `${overLimit}export const another = 1;`), 2);
  });

  it("counts named bindings from multi-variable and destructured declarations", () => {
    const source = `${values}
      export const first = 1, { nested: { second } } = { nested: { second: 2 } };
    `;
    assert.equal(valueExportExcess("src/example.ts", source), 1);
  });

  it("counts a runtime wildcard forwarding edge", () => {
    assert.equal(valueExportExcess("src/example.ts", `${atLimit}export * from "./extra.js";`), 1);
  });

  it.each([
    "src/models/nested/contracts.ts",
    "src/rules/nested/decisions.ts",
    "src/dashboard/ds/ui.tsx",
    "scripts/exports.ts",
  ])("exempts %s from the value export budget", (file) => {
    assert.equal(valueExportExcess(file, overLimit), 0);
  });

  it.each(["src/models-view/exports.ts", "src/rules-extra/exports.ts", "src/dashboard/ds/ui-next.tsx"])(
    "counts over-budget exports in %s",
    (file) => assert.equal(valueExportExcess(file, overLimit), 1),
  );

  it.each([
    "src/utils.ts",
    "tests/types.test.ts",
    "docs/shared",
    "common.json",
    "scripts/misc.mjs",
    "electron/constants.cjs",
    "nested/helpers.d.ts",
  ])("rejects the whole generic name in %s", (file) => {
    assert.equal(hasGenericFileName(file), true);
  });

  it.each(["src/run-types.ts", "docs/helpers/guide.md", "tests/shared-data.test.ts"])(
    "allows the more specific filename %s",
    (file) => assert.equal(hasGenericFileName(file), false),
  );
});
