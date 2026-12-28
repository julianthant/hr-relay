import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { balance, NATIVE_FILES, SERIAL_FILES, SERIAL_STORAGE_FILES } from "./ci-files.js";
import { ImportGraph } from "./import-graph.js";
import { balanceLandingSessions, readLandingSessions } from "./landing-sessions.js";
import { isDirectExecution } from "./scope-files.js";

const shardSeconds = 300;
const shardLimit = 2;
const landingLimit = 6;
const landingJobSeconds = 1800;
const durationsSchema = z.record(z.string().startsWith("tests/"), z.number().nonnegative());
const objectId = z.string().regex(/^[a-f0-9]{40}$/u);
const observations = z.array(z.strictObject({
  file: z.string().regex(/^tests\/(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+\.integration\.test\.ts$/u),
  blob: objectId,
  weight: z.number().nonnegative(),
  source: z.string().regex(/^https:\/\/github\.com\/julianthant\/hr-relay\/actions\/runs\/[1-9]\d*\/job\/[1-9]\d*$/u),
  commit: objectId,
})).max(33).refine(rows => new Set(rows.map(row => row.file)).size === rows.length, "Duplicate landing weight file");

const globalInputs = [
  "vitest.config.ts",
  "tests/support/duo-ceremony-setup.ts",
  "tests/support/private-temp-setup.ts",
];
const workflowExplorerTest = /^tests\/backend\/transports\/http\/routes\/explorer\.[^/]+\.integration\.test\.ts$/u;
const workflowFacts = "src/backend/assistant/plugins/workflows/facts.json";
const workflowFactsTest = "tests/backend/assistant/plugins/workflows/facts.integration.test.ts";
const schemaSources = new Set([
  "src/backend/storage/sqlite/authority-inspection.ts",
  "src/backend/storage/sqlite/migrations.ts",
  "src/backend/storage/sqlite/run-search-index.ts",
  "src/backend/storage/sqlite/run-state-facts.ts",
  "src/models/config/authority-schema-versions.ts",
]);
const schemaPredecessorTests = [
  "tests/backend/runs/lifecycle/run-record-service.authority-journal-and-settlement.integration.test.ts",
  "tests/backend/runs/queries/search.metadata-index.integration.test.ts",
  "tests/backend/runtime/writes/write-sequencer.claim-loss.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.worker-custody-boot.integration.test.ts",
  "tests/backend/storage/maintenance/upgrade.worker-custody-matrix.integration.test.ts",
  "tests/backend/storage/sqlite/authority-database.check-closure-store.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.aggregate-refresh.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.database-table-retirement.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.ocr-extractions.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.ocr-search.integration.test.ts",
  "tests/backend/storage/sqlite/migrations.storage-upgrade.integration.test.ts",
  "tests/backend/storage/sqlite/offline-restore.integration.test.ts",
  "tests/backend/storage/sqlite/run-store-contracts.write-sequencer.integration.test.ts",
  "tests/backend/storage/sqlite/worker-custody-migration.recovered-write.integration.test.ts",
  "tests/backend/storage/sqlite/worker-custody-predecessor.integration.test.ts",
  "tests/models/config/authority.integration.test.ts",
  "tests/models/events/timeline.integration.test.ts",
  "tests/rules/write-safety/write-safety.integration.test.ts",
];
const defaultExcluded: ReadonlySet<string> = new Set([...NATIVE_FILES, ...SERIAL_FILES, ...SERIAL_STORAGE_FILES]);

type FileTree = ReadonlyMap<string, string>;
type Importers = ReadonlyMap<string, readonly string[]>;

const runStateSources = new Set([
  "src/backend/runs/projections/run-queue-projection.ts",
  "src/backend/runs/projections/run-state-presentation.ts",
  "src/backend/storage/events/timeline-reader.ts",
  "src/backend/storage/sqlite/run-state-facts.ts",
  "src/backend/storage/sqlite/run-summaries.ts",
  "src/backend/storage/sqlite/timeline-repository.ts",
]);
const runStateProjectionTests = [
  "tests/backend/runs/projections/run-queue-projection.incremental-day.integration.test.ts",
  "tests/backend/runs/projections/run-queue-projection.served-queue-state.integration.test.ts",
  "tests/backend/runs/projections/run-queue-projection.the-queue-row-s-ordinal-class-links.integration.test.ts",
  "tests/backend/runs/projections/run-queue-projection.touched-runs.integration.test.ts",
  "tests/backend/runs/queries/activity-population.integration.test.ts",
  "tests/backend/runs/queries/ocr-record-members.integration.test.ts",
  "tests/backend/runs/queries/queue-summaries.integration.test.ts",
  "tests/backend/runs/queries/run-detail.checkpoint-read-bounds.integration.test.ts",
  "tests/backend/runs/queries/run-detail.run-queue-projection.integration.test.ts",
  "tests/backend/transports/http/routes/queue.integration.test.ts",
  "tests/backend/transports/http/routes/run-detail.integration.test.ts",
  "tests/backend/transports/http/subscriptions/dashboard-stream.change-envelope.integration.test.ts",
  "tests/backend/transports/http/subscriptions/dashboard-stream.lane-route.integration.test.ts",
  "tests/backend/transports/http/subscriptions/dashboard-stream.lane-snapshot.integration.test.ts",
  "tests/backend/transports/http/subscriptions/dashboard-stream.run-panel.integration.test.ts",
  "tests/backend/transports/http/subscriptions/dashboard-stream.snapshot-replay-and-backpressure.integration.test.ts",
  "tests/rules/runs/summary-derivation.activity-report.integration.test.ts",
];

export type AffectedTestsPlan = {
  core: boolean;
  shardCount: number;
  shards: string[][];
  pastCap: string[];
  excluded: string[];
};

function distancesFrom(changed: readonly string[], importers: Importers): Map<string, number> {
  const distances = new Map(changed.map(file => [file, 0]));
  const queue = [...distances];
  for (const [file, distance] of queue) {
    const incoming = importers.get(file);
    if (!incoming) continue;
    for (const importer of incoming) {
      if (distances.has(importer)) continue;
      distances.set(importer, distance + 1);
      queue.push([importer, distance + 1]);
    }
  }
  return distances;
}

function packInOrder(files: readonly string[], weight: (file: string) => number): string[][] {
  const shards: string[][] = [];
  let shard: string[] | undefined;
  let load = 0;
  for (const file of files) {
    const seconds = weight(file);
    if (shard === undefined || load + seconds > shardSeconds || seconds > shardSeconds) {
      shard = [];
      shards.push(shard);
      load = 0;
    }
    shard.push(file);
    load += seconds;
    if (seconds > shardSeconds) shard = undefined;
  }
  return shards;
}

function packByDistance(files: readonly string[], weight: (file: string) => number, limit: number, distances: ReadonlyMap<string, number>) {
  const budget = limit === landingLimit ? landingJobSeconds : shardSeconds;
  const bins = Array.from({ length: limit }, () => ({ files: [] as string[], load: 0 }));
  const pastCap: string[] = [];
  for (const file of files) {
    const seconds = weight(file);
    let bin = bins.find(candidate => candidate.load + seconds <= budget);
    if (!bin && distances.get(file) === 0) {
      bin = bins.reduce((lightest, candidate) => candidate.load < lightest.load ? candidate : lightest);
    }
    if (bin) {
      bin.files.push(file);
      bin.load += seconds;
    } else {
      pastCap.push(file);
    }
  }
  const shards = bins.filter(bin => bin.files.length > 0).map(bin => bin.files);
  return { shards, shardCount: shards.length + packInOrder(pastCap, weight).length, pastCap };
}

function spreadLanding(files: readonly string[], jobs: number, weight: (file: string) => number,
  options: { durations: Readonly<Record<string, number>>; supplemental: Readonly<Record<string, number>>; sessions: Readonly<Record<string, number>> }) {
  const { durations, supplemental, sessions } = options;
  const hinted = files.some(file => durations[file] === undefined && supplemental[file] !== undefined);
  const effective = (file: string) => Math.max(0.1, durations[file] ?? supplemental[file] ?? weight(file));
  if (files.some(file => sessions[file] !== undefined)) return balanceLandingSessions(files, jobs, effective, { durations, sessions });
  const shards = balance(files, jobs, hinted ? effective : weight);
  const unknown = (file: string) => durations[file] === undefined;
  const maximum = Math.ceil(files.filter(unknown).length / jobs);
  const bins = shards.map(shard => ({ shard, unmeasured: shard.filter(unknown), load: shard.reduce((sum, file) => sum + effective(file), 0) }));
  for (const bin of bins) {
    if (hinted) bin.unmeasured.sort((a, b) => effective(b) - effective(a) || a.localeCompare(b));
    for (const file of bin.unmeasured.splice(maximum)) {
      const target = hinted
        ? bins.filter(next => next !== bin && next.unmeasured.length < maximum)
          .reduce((least, next) => next.load < least.load ? next : least)
        : bins.reduce((least, next) => next.unmeasured.length < least.unmeasured.length ? next : least);
      bin.shard.splice(bin.shard.indexOf(file), 1);
      target.shard.push(file);
      target.unmeasured.push(file);
      bin.load -= effective(file);
      target.load += effective(file);
    }
  }
  return shards;
}

function pack(files: readonly string[], durations: Readonly<Record<string, number>>, limit: number,
  options: { distances: ReadonlyMap<string, number>; supplemental: Readonly<Record<string, number>>; sessions: Readonly<Record<string, number>> }) {
  const { distances, supplemental, sessions } = options;
  const landing = limit === landingLimit;
  const samples = landing
    ? Object.entries(durations).filter(([file]) => file.endsWith(".integration.test.ts")).map(([, seconds]) => seconds)
    : Object.values(durations);
  const measured = samples.filter(seconds => seconds > 0).sort((a, b) => a - b);
  const middle = (measured.length - 1) / 2;
  const fallback = landing && measured.length > 0
    ? measured.reduce((sum, seconds) => sum + seconds, 0) / measured.length
    : ((measured[Math.floor(middle)] ?? 1) + (measured[Math.ceil(middle)] ?? 1)) / 2;
  const weight = (file: string) => Math.max(0.1, durations[file] ?? fallback);
  if (limit <= shardLimit) return packByDistance(files, weight, limit, distances);
  if (landing) {
    const { shards, pastCap } = packByDistance(files, weight, limit, distances);
    const selected = shards.flat();
    const shardCount = Math.min(limit, packInOrder(selected, weight).length);
    return { shards: shardCount ? spreadLanding(selected, shardCount, weight, { durations, supplemental, sessions }) : [], shardCount, pastCap };
  }
  const shards = packInOrder(files, weight);
  return { shards: shards.slice(0, limit), shardCount: shards.length, pastCap: shards.slice(limit).flat() };
}

function readDurations(root: string): Readonly<Record<string, number>> {
  return durationsSchema.parse(JSON.parse(readFileSync(join(root, "scripts/test/ci-durations.json"), "utf8")));
}

function readLandingWeights(root: string, tree: ReadonlyMap<string, string>): Readonly<Record<string, number>> {
  const rows = observations.parse(JSON.parse(readFileSync(join(root, "scripts/test/landing-weights.json"), "utf8")));
  return Object.fromEntries(rows.filter(row => tree.get(row.file) === row.blob).map(row => [row.file, row.weight]));
}

function includeRelated(changed: string[], files: FileTree, distances: Map<string, number>) {
  if (changed.some(file => runStateSources.has(file))) {
    for (const file of runStateProjectionTests) if (files.has(file)) distances.set(file, 0);
  }
  if (changed.includes("src/backend/storage/sqlite/emergency-contact-filing-retry.ts")) {
    distances.set("tests/workflows/emergency-contact/workflow.stop-during-filing.integration.test.ts", 0);
  }
  if (changed.includes("src/backend/runtime/writes/write-input-rebuild.ts")) {
    distances.set("tests/backend/runtime/execution/run-executor.completed-recheck.integration.test.ts", 0);
  }
  if (changed.some(file => file.startsWith("src/workflows/"))) {
    for (const file of files.keys()) if (workflowExplorerTest.test(file) || file === workflowFactsTest) distances.set(file, 0);
  }
  if (changed.includes(workflowFacts) && files.has(workflowFactsTest)) distances.set(workflowFactsTest, 0);
  includeSchemaTests(changed, files, distances);
}

function includeSchemaTests(changed: string[], files: FileTree, distances: Map<string, number>) {
  if (changed.some(file => schemaSources.has(file))) {
    for (const file of schemaPredecessorTests) if (files.has(file)) distances.set(file, 0);
  }
}

export function createAffectedTestsPlanner(root: string, excludedTests: ReadonlySet<string> = defaultExcluded): (base: string, head: string, limit?: number) => AffectedTestsPlan {
  const durations = readDurations(root);
  const graph = new ImportGraph(root);
  const { git, commit } = graph;
  return (base, head, limit = shardLimit) => {
    const before = commit(base);
    const after = commit(head);
    const changed = git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", before, after, "--"])
      .toString().split("\0").filter(Boolean);
    if (changed.length === 0) return { core: false, shardCount: 0, shards: [], pastCap: [], excluded: [] };

    const files = graph.tree(after);
    const distances = distancesFrom(changed, graph.reverseImports(after, files));
    const removed = changed.filter(file => !files.has(file));
    if (removed.length > 0) {
      for (const [file, distance] of distancesFrom(removed, graph.reverseImports(before, graph.tree(before)))) {
        if (distance < (distances.get(file) ?? Infinity)) distances.set(file, distance);
      }
    }
    includeRelated(changed, files, distances);
    const global = changed.some(file => /^(?:package(?:-lock)?\.json|(?:vitest\.config|tsconfig)(?:\.[\w-]+)*\.[\w]+)$/u.test(file))
      || globalInputs.some(file => distances.has(file));
    const ordered = [...files.keys()].filter(file =>
      file.startsWith("tests/") && !file.startsWith("tests/perf/") && file.endsWith(".integration.test.ts")
      && (global || distances.has(file)))
      .sort((a, b) => (distances.get(a) ?? Infinity) - (distances.get(b) ?? Infinity) || a.localeCompare(b));
    const supplemental = limit === landingLimit ? readLandingWeights(root, files) : {};
    const sessions = limit === landingLimit ? readLandingSessions(root, files) : {};
    const packed = pack(ordered.filter(file => !excludedTests.has(file)), durations, limit, { distances, supplemental, sessions });
    return {
      core: global || packed.pastCap.length > 0,
      ...packed,
      excluded: ordered.filter(file => excludedTests.has(file)),
    };
  };
}

if (isDirectExecution(import.meta.url)) {
  const [base, head, cap, ...extra] = process.argv.slice(2);
  if (!base || !head || (cap !== "2" && cap !== "6") || extra.length > 0) {
    throw new Error("Usage: affected-tests <base-ref> <head-ref> <2|6>");
  }
  const plan = createAffectedTestsPlanner(process.cwd())(base, head, Number(cap));
  const underfilled = cap === "2" && plan.shards.length < Math.min(plan.shardCount, shardLimit);
  process.stdout.write(JSON.stringify({ ...plan, landing: cap === "6", ...(underfilled ? { underfilled } : {}) }) + "\n");
}
