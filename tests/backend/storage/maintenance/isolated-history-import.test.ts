import { readdirSync, rmSync } from "node:fs";
import { expect, it } from "vitest";
import { REFUSAL_CASES, refusalProbePath } from "../../../scripts/seeds/refusal-probe.js";
import { runEntry } from "../../../support/helpers/node-child.js";

const archives = (directory: string): string[] => readdirSync(directory, { recursive: true, encoding: "utf8" })
  .filter(entry => entry.includes("imported-history"));

it.each(REFUSAL_CASES)("seedPreviewHistory refuses the %s destination and writes no archive", async refusal => {
  const { stdout } = await runEntry([refusalProbePath, refusal], "development");
  const line = stdout.split("\n").find(row => row.startsWith("refusal-result ")) ?? "";
  const [directory = "", name] = line.slice("refusal-result ".length).split(" ");
  expect(directory).not.toBe("");
  expect(name).toMatch(/Error$/u);
  expect(archives(directory)).toEqual([]);
  rmSync(directory, { recursive: true, force: true });
});
