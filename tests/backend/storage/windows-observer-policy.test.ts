import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import { windowsObserverPolicyPrelude } from "../../../src/backend/storage/windows-observer-policy.js";

it.each(["binding", "snapshot"] as const)("admits the built private-path module graph for the %s observer", observer => {
  const metadata = new URL("../../../node_modules/.cache/relay/windows-observer-policy.cjs.json", import.meta.url);
  const { inputs, artifact } = z.object({
    inputs: z.array(z.object({ path: z.string() })),
    artifact: z.string().length(64),
  }).parse(JSON.parse(readFileSync(metadata, "utf8")));
  const sources = inputs.flatMap(({ path }, index) => path.startsWith("src/") ? [`${index}: ${path}`] : []);
  expect(() => windowsObserverPolicyPrelude(observer), sources.join("\n")).not.toThrow();
  expect(windowsObserverPolicyPrelude(observer)).toContain(artifact);
});
