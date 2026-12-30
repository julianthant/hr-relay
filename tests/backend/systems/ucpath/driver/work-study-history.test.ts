import { expect, it } from "vitest";
import { latestHire } from "../../../../../src/backend/systems/ucpath/driver/work-study-history.js";

it.each(["Loading…", "Unknown"])("refuses an older Hire while a newer action reads %s", action => {
  const left = [["EMP", "0", "05/01/2024", "0"], ["EMP", "0", "03/01/2026", "0"]];
  const right = ["Hire", action].map((value, index) => [JSON.stringify(left[index]), value, "", "", ""]);
  expect(latestHire({ left, right }, { left, right }, "0")).toBeUndefined();
});

it("joins the latest Hire by exact record and refuses shifted or duplicate history rows", () => {
  const left = [["EMP", "0", "05/01/2024", "0"], ["EMP", "1", "06/01/2026", "0"],
    ["EMP", "0", "03/01/2026", "0"], ["EMP", "0", "04/01/2026", "0"]];
  const history = { left, right: ["Hire", "Hire", "Hire", "Rehire"].map((action, index) => [JSON.stringify(left[index]), action, "", "", ""]) };
  expect(latestHire(history, history, "0")).toBe("03/01/2026");
  expect(latestHire(history, history, "2")).toBeUndefined();
  expect(latestHire(history, { ...history, left: [...left].reverse() }, "0")).toBeUndefined();
  const swapped = [...history.right.slice(0, 2), history.right[3], history.right[2]];
  expect(latestHire({ left, right: swapped }, history, "0")).toBeUndefined();
  const unpaired = history.right.map(([, ...cells]) => ["", ...cells]);
  expect(latestHire({ left, right: unpaired }, history, "0")).toBeUndefined();
  expect(latestHire({ left, right: left.map(() => ["", "Hire", "", "", ""]) }, history, "0")).toBeUndefined();
  const duplicate = { left: [...left.slice(0, 3), left[0]], right: [...history.right.slice(0, 3), history.right[0]] };
  expect(latestHire(duplicate, duplicate, "0")).toBeUndefined();
});
