import { readFileSync } from "node:fs";
import { z } from "zod";
import { expect, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";

function registeredCommand() {
  const { scripts } = z.object({ scripts: z.record(z.string(), z.string()) }).parse(JSON.parse(readFileSync("package.json", "utf8")));
  expect(scripts["speed:profile"]).toContain("scripts/bench/speed-profile.ts");
  return scripts;
}

function invokesProfile(source: string): boolean {
  return /\bspeed:profile\b|\bspeed-profile\.(?:[cm]?[jt]s)\b/u.test(source);
}

it("keeps the speed command out of automated entry points", () => {
  const paths = gitVisibleFiles([".github", ".githooks", ".husky", "hooks", "tests", "fleet.toml", "scripts/ci", "scripts/test"]);
  const automated = paths.filter(path => !path.endsWith(".md") && !path.endsWith("operator-speed-profile.test.ts"));
  expect(automated.filter(path => invokesProfile(readFileSync(path, "utf8")))).toEqual([]);
  const scripts = registeredCommand();
  expect(Object.entries(scripts).filter(([name, command]) => name !== "speed:profile" && invokesProfile(command))).toEqual([]);
});

it.each(["npm run speed:profile -- --seeded", "node --import tsx scripts/bench/speed-profile.ts", "import('./speed-profile.js')"])(
  "detects an automated invocation through %s", source => {
    expect(invokesProfile(registeredCommand()["speed:profile"])).toBe(true);
    expect(invokesProfile(source)).toBe(true);
  });

it("permits the report library in tests", () => {
  expect(invokesProfile(registeredCommand()["speed:profile"])).toBe(true);
  expect(invokesProfile("import { speedRow } from './speed-profile-report.js'")).toBe(false);
});
