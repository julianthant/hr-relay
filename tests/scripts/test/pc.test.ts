import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LINUX_NATIVE_FILES, NATIVE_FILES, SERIAL_FILES, SERIAL_STORAGE_FILES } from "../../../scripts/test/ci-files.js";
import { pcFingerprint, selectPcFiles } from "../../../scripts/test/pc.js";

const suite = readdirSync("tests", { recursive: true, encoding: "utf8" })
  .map(file => `tests/${file.replaceAll("\\", "/")}`)
  .filter(file => file.endsWith(".test.ts") && !file.startsWith("tests/perf/"))
  .sort();
const hostOnly = [...NATIVE_FILES, ...SERIAL_FILES, ...SERIAL_STORAGE_FILES].filter(file => !LINUX_NATIVE_FILES.includes(file));

describe("full-suite selection", () => {
  it("keeps every unit, integration and architecture file outside the host lists", () => {
    expect(selectPcFiles(suite)).toEqual(suite.filter(file => !hostOnly.includes(file)));
    expect(selectPcFiles(suite)).toEqual(expect.arrayContaining([...LINUX_NATIVE_FILES]));
  });

  it("narrows to named suite files and refuses any other path", () => {
    expect(selectPcFiles(suite, ["tests/scripts/test/pc.test.ts"])).toEqual(["tests/scripts/test/pc.test.ts"]);
    expect(() => selectPcFiles(suite, ["tests/missing.test.ts"])).toThrow("Not in the full suite: tests/missing.test.ts");
    expect(() => selectPcFiles(suite, [SERIAL_FILES[0]])).toThrow("Not in the full suite");
  });
});

describe("full-suite error fingerprint", () => {
  const error = "AssertionError: expected 3 to be 4 in <tmp>/run-Ab12/state.db\n    at <root>/tests/a.test.ts:10:5";

  it("ignores line numbers, counts, temp names and identifiers", () => {
    const again = "AssertionError: expected 5 to be 9 in <tmp>/run-Zz98/state.db\n    at <root>/tests/a.test.ts:44:1";
    expect(pcFingerprint(again)).toBe(pcFingerprint(error));
    expect(pcFingerprint("run 6af4b351-cbb7-4d3e-a782-edb5831d493b failed"))
      .toBe(pcFingerprint("run 7bf4b351-cbb7-4d3e-a782-edb5831d493c failed"));
  });

  it("separates different errors", () => {
    expect(pcFingerprint("TypeError: x is not a function")).not.toBe(pcFingerprint(error));
  });
});
