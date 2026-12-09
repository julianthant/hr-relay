import assert from "node:assert/strict";
import { readFile } from "node:fs";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { yieldToTimersAndRequests } from "../../../../../src/backend/app/composition/dashboard/startup-turn.js";

const scheduleFrom = {
  "an I/O callback": (work: () => void) => { readFile(fileURLToPath(import.meta.url), () => { work(); }); },
  "an immediate": (work: () => void) => { setImmediate(work); },
  "a timer": (work: () => void) => { setTimeout(work, 0); },
};

it.each(Object.keys(scheduleFrom) as (keyof typeof scheduleFrom)[])("runs a due timer before it resumes when called from %s", async context => {
  const order = await new Promise<string[]>((resolve, reject) => {
    scheduleFrom[context](() => {
      const seen: string[] = [];
      setTimeout(() => { seen.push("timer"); }, 0);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      yieldToTimersAndRequests().then(() => { seen.push("resumed"); resolve(seen); }, reject);
    });
  });
  assert.deepEqual(order, ["timer", "resumed"]);
});
