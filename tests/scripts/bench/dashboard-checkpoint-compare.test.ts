import { expect, it } from "vitest";
import { comparisonTable, hostLoadLine, pairLaunchOrder } from "../../../scripts/bench/dashboard-checkpoint-compare.js";
import { summarizeMeasure } from "../../../scripts/bench/dashboard-checkpoint-report.js";

const measure = (name: string, samples: number[]) => summarizeMeasure({ name, unit: "ms", samples, target: { p: "p95", limit: 1000 } });

it("alternates which commit launches first in each pair", () => {
  expect(pairLaunchOrder(3)).toEqual(["base", "head", "head", "base", "base", "head"]);
});

it("prints base and head p50, p95, range and samples per measure with the difference", () => {
  const base = [measure("Queue first read", [400, 420, 410]), measure("Quit time", [900, 950, 920]), measure("Settings warm read", [])];
  const head = [measure("Queue first read", [300, 310, 305]), measure("Quit time", [930, 1000, 960]), measure("Settings warm read", [40])];
  expect(comparisonTable(base, head).split("\n")).toEqual([
    "| Measure | Unit | Base p50 | Base p95 | Base range | Base samples | Head p50 | Head p95 | Head range | Head samples | Difference |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    "| Queue first read | ms | 410 | 420 | 400–420 | 3 | 305 | 310 | 300–310 | 3 | head lower |",
    "| Quit time | ms | 920 | 950 | 900–950 | 3 | 960 | 1000 | 930–1000 | 3 | no measurable difference |",
    "| Settings warm read | ms | n/a | n/a | n/a–n/a | 0 | 40.0 | 40.0 | 40.0–40.0 | 1 | unmeasured |",
  ]);
});

it("reports a head range wholly above the base range as higher", () => {
  expect(comparisonTable([measure("Quit time", [100, 110])], [measure("Quit time", [200, 210])])).toContain("| head higher |");
});

it("reports a skipped screen's note instead of a difference", () => {
  const skipped = summarizeMeasure({ name: "OCR review first read", unit: "ms", samples: [], target: { p: "p95", limit: 1000 }, note: "not seeded (#2712)" });
  expect(comparisonTable([skipped], [skipped])).toContain("| 0 | not seeded (#2712) |");
});

it("refuses tables whose measures differ", () => {
  expect(() => comparisonTable([measure("Quit time", [1])], [measure("Queue first read", [1])])).toThrow("checkpoint-compare-measure-missing");
  expect(() => comparisonTable([measure("Quit time", [1])], [measure("Quit time", [1]), measure("Queue first read", [1])])).toThrow("checkpoint-compare-measure-missing");
});

it("states host load at start and peak", () => {
  expect(hostLoadLine({ cpus: 10, oneMinute: { start: 1.5, peak: 3.25 }, fiveMinute: { start: 2, peak: 2.5 } }))
    .toBe("Host load on 10 CPUs: 1-minute 1.50 at start and 3.25 at peak; 5-minute 2.00 at start and 2.50 at peak.");
});
