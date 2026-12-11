import { execFileSync } from "node:child_process";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { withBenchmarkCheckout } from "./clone-browser.js";
import { pairLaunchOrder, type CompareSide, type HostLoad } from "./dashboard-checkpoint-compare.js";
import { freeLockPort, trackLoad, walkLaunch, type ServeEntry } from "./dashboard-checkpoint-launch.js";
import type { CheckpointLaunch } from "./dashboard-checkpoint-report.js";
import { openSeededStore, type CheckpointStore } from "./dashboard-checkpoint-store.js";
import { withSeededStore } from "./seeded-store.js";
import type { SeededStoreSize } from "./seeded-store-options.js";

const SERVE_BUILD = `
import { checkpointServe } from "./scripts/bench/dashboard-checkpoint-launch.ts";
process.stdout.write("\\n" + JSON.stringify(await checkpointServe(process.argv[1], "private", Number(process.argv[2]))) + "\\n");
`;
const ServeEntrySchema = z.strictObject({ entry: z.string().min(1), execArgv: z.array(z.string()) });

type Side = Readonly<{ checkout: string; serve: ServeEntry; store: CheckpointStore; lockPort: number }>;
type PairInput = Readonly<{ base: string; head: string; size: SeededStoreSize; shape: "bundle" | "tsx"; pairs: number; warmReads: number;
  output: string; signal: AbortSignal }>;
export type PairResult = Readonly<{ base: readonly CheckpointLaunch[]; head: readonly CheckpointLaunch[]; load: HostLoad }>;

function assertSeededHarness(sha: string): void {
  try { execFileSync("git", ["cat-file", "-e", `${sha}:scripts/bench/seeded-store-options.ts`], { stdio: "ignore" }); }
  catch { throw new Error("checkpoint-compare-sha-unsupported"); }
}

export function buildServe(checkout: string, shape: "bundle" | "tsx"): ServeEntry {
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", SERVE_BUILD, "--", shape, String(process.pid)],
    { cwd: checkout, env: workerBootstrapEnvironment(), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const line = output.trim().split("\n").at(-1);
  if (line === undefined) throw new Error("checkpoint-compare-serve-missing");
  return ServeEntrySchema.parse(JSON.parse(line));
}

async function launchSides(sides: Readonly<Record<CompareSide, Side>>, input: PairInput): Promise<PairResult> {
  const launched: Record<CompareSide, CheckpointLaunch[]> = { base: [], head: [] };
  const launch = async (side: CompareSide, kind: "first-use" | "timed") => {
    const { checkout, serve, store, lockPort } = sides[side];
    const pending = await walkLaunch({ kind, serve, checkout, ...store, warmReads: input.warmReads, output: input.output, signal: input.signal, lockPort });
    return await pending.finish();
  };
  for (const side of ["base", "head"] as const) await launch(side, "first-use");
  const stopLoad = trackLoad();
  try {
    for (const side of pairLaunchOrder(input.pairs)) launched[side].push(await launch(side, "timed"));
    return { ...launched, load: stopLoad() };
  } finally { stopLoad(); }
}

async function openSide(input: PairInput, checkout: string, directory: string, serve: ServeEntry): Promise<Side> {
  return { checkout, serve, store: await openSeededStore(directory, input.size), lockPort: await freeLockPort() };
}

function runOnCheckouts(input: PairInput, checkouts: Readonly<Record<CompareSide, string>>): Promise<PairResult> {
  const serves = { base: buildServe(checkouts.base, input.shape), head: buildServe(checkouts.head, input.shape) };
  return withSeededStore(input.size, baseStore => withSeededStore(input.size, async headStore => await launchSides({
    base: await openSide(input, checkouts.base, baseStore, serves.base), head: await openSide(input, checkouts.head, headStore, serves.head),
  }, input), { checkout: checkouts.head, signin: true }), { checkout: checkouts.base, signin: true });
}

export async function runCheckpointPairs(input: PairInput): Promise<PairResult> {
  assertSeededHarness(input.base);
  assertSeededHarness(input.head);
  return await withBenchmarkCheckout(input.base, base => withBenchmarkCheckout(input.head, head => runOnCheckouts(input, { base, head })));
}
