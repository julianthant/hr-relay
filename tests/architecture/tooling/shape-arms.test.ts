import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { restTupleFindings, effectAndTimerFindings, hasGenericFileName, SHAPE_ARM_RULES, valueExportExcess } from "./helpers/shape-arms.js";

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
  it("counts fixed and optional rest slots against the four positional parameters", () => {
    const root = mkdtempSync(join(tmpdir(), "rest-tuples-"));
    try {
      writeFileSync(join(root, "over.ts"), `
        function fixed(a, b, ...[c, d, e]: [C, D, E]) {}
        const optional = (a, ...[b, c, d, e]: [B, C, D, E?]) => {};
        type Tail = [b: B, c: C, d: D, e?: E];
        class Example { method(a, ...args: Tail) {} }
        function forwarded(a, ...args: Parameters<typeof four>) {}
        function four(a, b, c, d) {}
        const contextual: (a: A, b: B, c: C, d: D, e: E) => void = (...[a, , , , e]) => {};
        function inferred(a, ...[b, , d, e]) {}
        function nested(...[a, b, c, d, ...[e]]) {}
        function deep(a, ...[b, ...[, ...[d, e]]]) {}
        function constrained<T extends [number, number, number, number, number]>(...args: T) {}
        function choice<T extends [A] | [A, B, C, D?]>(first, ...args: T) {}
      `);
      writeFileSync(join(root, "allowed.ts"), `
        function fixed(a, ...[b, c, d]: [B, C, D]) {}
        const contextual: (a: A, b: B, c: C, d: D) => void = (...[a, , , d]) => {};
        function inferred(a, ...[b, , d]) {}
        function spread(...[a, b, c, d, ...tail]) {}
        function nestedFour(...[a, b, ...[c, d, ...tail]]) {}
        function nestedValue(...[a, b, c, [d, e]]) {}
        function constrainedFour<T extends [A, B, C, D?]>(...args: T) {}
        function array<T extends number[]>(...args: T) {}
        function many<T>(...args: T[]) {}
        function options({ a, b, c, d, e }: Options) {}
      `);
      assert.deepEqual(restTupleFindings(root, ["over.ts", "allowed.ts"]), {
        "over.ts#fixed": 1, "over.ts": 2, "over.ts#method": 1, "over.ts#forwarded": 1, "over.ts#inferred": 1,
        "over.ts#nested": 1, "over.ts#deep": 1, "over.ts#constrained": 1, "over.ts#choice": 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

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

  describe("effects and timers", () => {
    const source = [
      "useEffect(() => {});",
      "React.useLayoutEffect(() => {});",
      "setTimeout(run, 1); window.setInterval(run, 1);",
      "requestAnimationFrame(run); requestIdleCallback(run);",
      "const unused = useEffect;",
    ].join("\n");
    const find = (file: string) => effectAndTimerFindings("/repo", [file], () => source);

    it("counts effect hook calls and timer calls per dashboard file", () => {
      assert.deepEqual(find("src/dashboard/panel.tsx"), {
        [SHAPE_ARM_RULES.effectHooks]: { "src/dashboard/panel.tsx": 2 },
        [SHAPE_ARM_RULES.timerCalls]: { "src/dashboard/panel.tsx": 4 },
      });
    });

    it.each(["src/backend/panel.ts", "src/dashboard-other/panel.tsx", "tests/dashboard/panel.tsx"])(
      "ignores the same calls in %s",
      (file) => assert.deepEqual(find(file), { [SHAPE_ARM_RULES.effectHooks]: {}, [SHAPE_ARM_RULES.timerCalls]: {} }),
    );
  });
});
