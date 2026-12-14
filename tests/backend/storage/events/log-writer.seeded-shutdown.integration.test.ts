import { expect, it } from "vitest";
import { runFreshStore } from "../../../support/fixtures/log-writer-seeded/fresh-store.js";

it("drains the dashboard log writer on the first shutdown of a fresh 913-run store", async () => {
  const output = await runFreshStore();
  expect(output).toContain('"results"');
}, 180_000);
