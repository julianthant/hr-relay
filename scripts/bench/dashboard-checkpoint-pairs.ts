import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { CHECKPOINT_BUILD_ENTRY } from "./dashboard-checkpoint-build.js";
import type { Capture } from "./dashboard-checkpoint-captures.js";
import { pairLaunchOrder, type CompareSide, type HostLoad } from "./dashboard-checkpoint-compare.js";
import { freeLockPort, trackLoad, walkLaunch, type ServeEntry } from "./dashboard-checkpoint-launch.js";
import type { CheckpointLaunch } from "./dashboard-checkpoint-report.js";
import { openSeededStore, type CheckpointStore } from "./dashboard-checkpoint-store.js";
import { withSeededStore } from "./seeded-store.js";
import type { SeededStoreSize } from "./seeded-store-options.js";

const ServeEntrySchema = z.strictObject({ entry: z.string().min(1), execArgv: z.array(z.string()) });

type Checkout = Readonly<{ path: string; retain: () => void }>;
type Side = Readonly<{ checkout: string; serve: ServeEntry; store: CheckpointStore; lockPort: number }>;
type PairInput = Readonly<{ captures: Capture[]; base: string; head: string; size: SeededStoreSize; shape: "bundle" | "tsx"; pairs: number; warmReads: number;
  output: string; signal: AbortSignal }>;
export type PairResult = Readonly<{ base: readonly CheckpointLaunch[]; head: readonly CheckpointLaunch[]; load: HostLoad }>;

function assertSeededHarness(sha: string): void {
  try { execFileSync("git", ["cat-file", "-e", `${sha}:${CHECKPOINT_BUILD_ENTRY}`], { stdio: "ignore" }); }
  catch (cause) { throw new Error(`checkpoint-compare-sha-unsupported: ${sha}`, { cause }); }
}

export function buildServe(checkout: string, shape: "bundle" | "tsx"): ServeEntry {
  const output = execFileSync(process.execPath, ["--import", "tsx", CHECKPOINT_BUILD_ENTRY, shape, String(process.pid)],
    { cwd: checkout, env: workerBootstrapEnvironment(), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const line = output.trim().split("\n").at(-1);
  if (line === undefined) throw new Error("checkpoint-compare-serve-missing");
  return ServeEntrySchema.parse(JSON.parse(line));
}

async function withCheckpointCheckout<T>(sha: string, use: (checkout: Checkout) => Promise<T>): Promise<T> {
  const { checkoutGit } = await import("../profiles/headless-copy-signin.js");
  const repo = process.cwd(), root = mkdtempSync(join(realpathSync(tmpdir()), "relay-bench-code-"));
  const path = join(root, "checkout");
  let added = false, retained = false;
  try {
    checkoutGit(repo, ["worktree", "add", "--detach", path, sha]);
    added = true;
    const options = { cwd: path, env: workerBootstrapEnvironment(), stdio: "inherit" } as const;
    execFileSync("npm", ["ci"], options);
    execFileSync("npm", ["run", "web:build"], options);
    return await use({ path, retain: () => { retained = true; } });
  } finally {
    if (retained) process.stderr.write(`Checkpoint checkout retained for closure verification at ${path}\n`);
    else {
      if (added) checkoutGit(repo, ["worktree", "remove", "--force", path]);
      rmdirSync(root);
    }
  }
}

async function launchSides(sides: Readonly<Record<CompareSide, Side>>, input: PairInput): Promise<PairResult> {
  const launched: Record<CompareSide, CheckpointLaunch[]> = { base: [], head: [] };
  const launch = async (side: CompareSide, kind: "first-use" | "timed") => {
    const { checkout, serve, store, lockPort } = sides[side];
    const pending = await walkLaunch({ captures: input.captures, kind, serve, checkout, ...store, warmReads: input.warmReads, output: input.output, signal: input.signal, lockPort });
    return await pending.finish();
  };
  for (const side of ["base", "head"] as const) await launch(side, "first-use");
  const stopLoad = trackLoad();
  try {
    for (const side of pairLaunchOrder(input.pairs)) launched[side].push(await launch(side, "timed"));
    return { ...launched, load: stopLoad() };
  } finally { stopLoad(); }
}

function withSideStore<T>(size: SeededStoreSize, checkout: Checkout, serve: ServeEntry, use: (side: Side) => Promise<T>): Promise<T> {
  return withSeededStore(size, async (directory, retainStore) => {
    const retain = () => { retainStore(); checkout.retain(); };
    const store = await openSeededStore(directory, size, retain);
    return await use({ checkout: checkout.path, serve, store, lockPort: await freeLockPort() });
  }, { checkout: checkout.path, signin: true });
}

function runOnCheckouts(input: PairInput, checkouts: Readonly<Record<CompareSide, Checkout>>): Promise<PairResult> {
  const serves = { base: buildServe(checkouts.base.path, input.shape), head: buildServe(checkouts.head.path, input.shape) };
  return withSideStore(input.size, checkouts.base, serves.base, base =>
    withSideStore(input.size, checkouts.head, serves.head, head => launchSides({ base, head }, input)));
}

export async function runCheckpointPairs(input: PairInput): Promise<PairResult> {
  assertSeededHarness(input.base);
  assertSeededHarness(input.head);
  return await withCheckpointCheckout(input.base, base => withCheckpointCheckout(input.head, head => runOnCheckouts(input, { base, head })));
}
