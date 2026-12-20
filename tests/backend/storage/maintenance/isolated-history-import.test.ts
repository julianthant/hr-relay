import { readdirSync, rmSync } from "node:fs";
import { expect, it } from "vitest";
import { refusalProbePath, REFUSALS } from "../../../scripts/seeds/refusal-probe.js";
import { runEntry } from "../../../scripts/seeds/node-child.js";

const archives = (directory: string): string[] => readdirSync(directory, { recursive: true, encoding: "utf8" })
  .filter(entry => entry.includes("imported-history"));

it.each(Object.entries(REFUSALS))("seedPreviewHistory refuses the %s destination with the %s message fragment and writes no archive", async (refusal, expected) => {
  const { stdout } = await runEntry([refusalProbePath, refusal], "development");
  const line = stdout.split("\n").find(row => row.startsWith("refusal-result ")) ?? "";
  const [directory = "", ...message] = line.slice("refusal-result ".length).split(" ");
  try {
    expect(directory).not.toBe("");
    expect(message.join(" ")).toContain(expected);
    expect(archives(directory)).toEqual([]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
