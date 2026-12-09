import { createHash } from "node:crypto";
import type { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { transitionBrowserRootLaunch, type BrowserRootLaunchEvent } from "../../rules/sessions/browser-root-transition.js";
import { BrowserRootsSchema, type BrowserRoot, type BrowserRootsDocument, type StoppedBrowserRoot, type StoppedBrowserRootsDocument, type StoppedBrowserRootsV1Schema, type StoppedBrowserRootsV2Schema } from "./browser-root-contract.js";
import { BrowserRootUnavailableError } from "./browser-root-launch.js";

const Generation = BrowserRootsSchema.shape.nextGeneration;

export type BrowserRegistryDraft = (Omit<BrowserRootsDocument, "roots"> | Omit<z.infer<typeof StoppedBrowserRootsV2Schema>, "roots"> | Omit<z.infer<typeof StoppedBrowserRootsV1Schema>, "roots">)
  & Readonly<{ roots: readonly StoppedBrowserRoot[] }>;
export const encode = (value: unknown) => Buffer.from(canonicalJsonStringify(value));
export const digest = (value: unknown) => createHash("sha256").update(encode(value)).digest("hex");
export const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);
export function advanceLaunch(launch: BrowserRoot["launch"], event: BrowserRootLaunchEvent): BrowserRoot["launch"] {
  const transition = transitionBrowserRootLaunch(launch.state, event);
  if ("refused" in transition) throw new BrowserRootUnavailableError({ cause: transition });
  return { ...launch, state: transition.state };
}
export function recoverLaunch({ launch, native }: Pick<BrowserRoot, "launch" | "native">): BrowserRoot["launch"] {
  return advanceLaunch(launch, { type: "recover", launchDigest: digest(launch), observation: native });
}
export function increment(value: number): number {
  return Generation.parse(value + 1);
}
export function assertRow(document: StoppedBrowserRootsDocument, expected: StoppedBrowserRoot): StoppedBrowserRoot {
  const row = document.roots.find(row => row.directory === expected.directory);
  if (row === undefined || !same(row, expected)) throw new BrowserRootUnavailableError();
  return row;
}
export function replaceRow(document: StoppedBrowserRootsDocument, before: StoppedBrowserRoot, after: StoppedBrowserRoot): BrowserRegistryDraft {
  assertRow(document, before);
  return { ...document, roots: document.roots.map(row => row.directory === before.directory ? after : row) };
}
