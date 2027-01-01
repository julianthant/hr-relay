import { z } from "zod";
import { isDirectExecution } from "./scope-files.js";

const suiteNames = ["unit", "integration", "architecture"] as const;
const workflowSchema = z.enum(["fast", "portable", "release"]);
const contextSchema = z.object({
  workflow: workflowSchema, event: z.enum(["pull_request", "push", "workflow_dispatch"]),
  landing: z.boolean().optional(),
  base: z.string(), head: z.string(), draft: z.boolean(), filters: z.record(z.string(), z.string()),
  affected: z.object({ core: z.boolean(), underfilled: z.boolean().optional(), shardCount: z.number().int().nonnegative(),
    pastCapCount: z.number().int().nonnegative().optional(),
    shards: z.array(z.array(z.string().startsWith("tests/")).min(1)) }).optional(),
});
const matrixSchema = z.object({ include: z.array(z.object({
  suite: z.enum(["unit", "integration", "architecture", "native"]),
  shard: z.number().int().positive(), shards: z.number().int().positive(),
  files: z.array(z.string().startsWith("tests/")).min(1).optional(),
})) });
export const ciPlanSchema = z.object({
  workflow: workflowSchema, fullRelease: z.boolean(), coverage: z.boolean(),
  redOnBase: z.boolean(), lint: z.boolean(), perf: z.boolean(), smoke: z.boolean(),
  unit: z.boolean(), integration: z.boolean(), architecture: z.boolean(),
  ubuntu: matrixSchema, macos: matrixSchema,
  fastShards: z.object({ landing: z.boolean(), integration: z.number().int().nonnegative() }).optional(),
  testJobs: z.number().int().nonnegative(),
}).refine(plan => plan.testJobs === plan.ubuntu.include.length + plan.macos.include.length,
  "CI matrix count is inconsistent.");
export type CiPlan = z.infer<typeof ciPlanSchema>;

type Context = z.infer<typeof contextSchema>;
const jobs = (suite: z.infer<typeof matrixSchema>["include"][number]["suite"], shards: number) =>
  Array.from({ length: shards }, (_, i) => ({ suite, shard: i + 1, shards }));

function validateFast(context: Context, fast: boolean) {
  const workingBranch = /^(?:task|feat|fix|chore|ci|docs|refactor|perf|test|deps|revert|dependabot)\/.+/u;
  if (fast !== (context.event === "push") || (fast && (context.base !== "development" || context.draft || !workingBranch.test(context.head)))) {
    throw new Error("Fast CI requires a working branch push.");
  }
}

function validateRelease(context: Context, manual: boolean, release: boolean) {
  if (context.workflow === "portable" && (manual || context.base !== "staging")) {
    throw new Error("Portable CI requires a staging pull request.");
  }
  if (release && !manual && context.base !== "main") {
    throw new Error("Release CI requires a main pull request or manual release.");
  }
  const push = context.event === "push";
  const requiredFilters = ["shared", ...suiteNames, ...(push ? ["smoke"] : [])];
  if (!manual && requiredFilters.some(name => !["true", "false"].includes(context.filters[name]))) {
    throw new Error("Path-filter outputs are incomplete or invalid.");
  }
}

function affectedShards(context: Context, fast: boolean) {
  if (!fast && context.affected === undefined) return [];
  if (fast && context.affected !== undefined) {
    const { shards, shardCount, pastCapCount } = context.affected;
    const expected = Math.min(shardCount, context.landing ? 6 : 2);
    if (context.affected.underfilled) {
      if (context.landing || !context.affected.core || shards.length >= expected
        || pastCapCount === undefined || pastCapCount < shardCount - shards.length) {
        throw new Error("Invalid omitted shard plan.");
      }
    } else if (shards.length !== expected) {
      throw new Error("Affected shard count does not match the push cap.");
    }
    return shards;
  }
  throw new Error("Only fast CI takes the affected integration plan.");
}

function selectSuites(context: Context, manual: boolean, fast: boolean, coverage: boolean) {
  const enabled = (suite: typeof suiteNames[number]) =>
    manual || coverage || context.filters.shared === "true" || context.filters[suite] === "true";
  const selected = { unit: enabled("unit"), integration: enabled("integration"), architecture: enabled("architecture") };
  const affected = affectedShards(context, fast);
  if (fast) selected.integration = affected.length > 0;
  if (!manual && context.draft) {
    selected.integration = false;
    selected.architecture = false;
  }
  return { selected, affected };
}

function buildMatrix({ selected, affected }: ReturnType<typeof selectSuites>, fast: boolean, fullRelease: boolean, landing: boolean) {
  const ubuntu = [
    ...(selected.unit ? jobs("unit", fast ? (landing ? 2 : 5) : 3) : []),
    ...(selected.architecture ? jobs("architecture", fast && !landing ? 3 : 2) : []),
    ...(fast ? affected.map((files, i) => ({ suite: "integration" as const, shard: i + 1, shards: affected.length, files }))
      : selected.integration ? jobs("integration", 30) : []),
  ];
  const nativeShards = selected.integration ? 5 : selected.unit ? 1 : 0;
  const macos = fullRelease ? jobs("native", nativeShards) : [];
  return { ubuntu, macos };
}

function smokeEnabled(context: Context, manual: boolean, fast: boolean) {
  return !manual && !context.draft && (!fast || (context.landing === true && context.filters.smoke === "true"));
}

export function createCiPlan(input: unknown): CiPlan {
  const context = contextSchema.parse(input);
  const manual = context.event === "workflow_dispatch";
  const fast = context.workflow === "fast";
  const release = context.workflow === "release";
  validateFast(context, fast);
  validateRelease(context, manual, release);
  const stagingCut = release && !manual && context.head === "staging";
  const coverage = stagingCut && !context.draft;
  const fullRelease = release && (manual || stagingCut || context.head.startsWith("hotfix/"));
  const suites = selectSuites(context, manual, fast, coverage);
  const landing = context.landing === true;
  const { ubuntu, macos } = buildMatrix(suites, fast, fullRelease, landing);
  const plan = ciPlanSchema.parse({ ...suites.selected, workflow: context.workflow, fullRelease, coverage,
    ...(fast ? { fastShards: { landing, integration: suites.affected.length } } : {}),
    redOnBase: fast && context.head.startsWith("task/"), lint: true,
    perf: !fast && !manual && !context.draft,
    smoke: smokeEnabled(context, manual, fast),
    ubuntu: { include: ubuntu }, macos: { include: macos },
    testJobs: ubuntu.length + macos.length,
  });
  if (fast) verifyFastMatrix(plan);
  return plan;
}

const resultsSchema = z.record(z.string(), z.object({ result: z.enum(["success", "failure", "cancelled", "skipped"]) }));
type Results = z.infer<typeof resultsSchema>;
function requireResult(results: Results, job: string, expected: "success" | "skipped"): void {
  if (results[job]?.result !== expected) throw new Error(`CI ${job} must be ${expected}.`);
}

export function verifyUnitProof(input: unknown, outcomes: unknown): void {
  const plan = ciPlanSchema.parse(input);
  const results = resultsSchema.parse(outcomes);
  requireResult(results, "changes", "success");
  if (plan.unit) {
    requireResult(results, "ubuntu", "success");
    if (plan.workflow === "release") {
      requireResult(results, "macos", plan.fullRelease ? "success" : "skipped");
    }
  }
}

function verifyTestJobs(plan: CiPlan, results: Results) {
  if (plan.workflow !== "fast") {
    for (const job of ["integration", "architecture"]) requireResult(results, job, "success");
  }
  requireResult(results, "ubuntu", plan.unit || plan.integration || plan.architecture ? "success" : "skipped");
  if (plan.workflow === "release") {
    requireResult(results, "unit-proofs", "success");
    requireResult(results, "macos", plan.fullRelease && (plan.unit || plan.integration) ? "success" : "skipped");
  }
  if (plan.coverage) requireResult(results, "coverage", "success");
}

function verifyFastMatrix(plan: CiPlan) {
  const expected = plan.fastShards;
  if (!expected || expected.integration > (expected.landing ? 6 : 2) || plan.integration !== (expected.integration > 0)
    || (!expected.landing && plan.smoke) || plan.macos.include.length > 0) {
    throw new Error("Invalid fast shard plan.");
  }
  const architectureShards = expected.landing ? 2 : 3;
  const unitShards = expected.landing ? 2 : 5;
  const rows = [
    ...jobs("unit", plan.unit ? unitShards : 0),
    ...jobs("architecture", plan.architecture ? architectureShards : 0),
    ...jobs("integration", expected.integration),
  ];
  if (rows.length !== plan.testJobs || rows.some(({ suite, shard, shards }, index) => {
    const row = plan.ubuntu.include[index];
    return row.suite !== suite || row.shard !== shard || row.shards !== shards || (row.files !== undefined) !== (suite === "integration");
  })) throw new Error("Fast matrix does not match the planned shards.");
}

export function verifyProofs(input: unknown, outcomes: unknown): void {
  const plan = ciPlanSchema.parse(input);
  const results = resultsSchema.parse(outcomes);
  if (plan.workflow === "fast") {
    verifyFastMatrix(plan);
    for (const job of ["checks", "docs"]) requireResult(results, job, "success");
    requireResult(results, "red-on-base", plan.redOnBase ? "success" : "skipped");
  } else {
    for (const job of ["lint", "static", "privacy"]) requireResult(results, job, "success");
    requireResult(results, "perf", plan.perf ? "success" : "skipped");
  }
  verifyTestJobs(plan, results);
  requireResult(results, "smoke", plan.smoke ? "success" : "skipped");
  verifyUnitProof(plan, results);
}

export function verifyCiResults(input: unknown, outcomes: unknown): void {
  const plan = ciPlanSchema.parse(input);
  const results = resultsSchema.parse(outcomes);
  verifyProofs(plan, results);
}

export function publishTimings(input: unknown, outcomes: unknown): boolean {
  const plan = ciPlanSchema.parse(input);
  const results = resultsSchema.parse(outcomes);
  try {
    verifyProofs(plan, results);
  } catch (error) {
    if (error instanceof Error && /^CI \S+ must be (?:success|skipped)\.$/u.test(error.message)) return false;
    throw error;
  }
  return plan.testJobs > 0;
}

const workflowsSchema = z.array(z.object({ id: z.number().int().positive(), path: z.string() }));
export function registeredTimingWorkflows(input: unknown): number[] {
  return workflowsSchema.parse(input).filter(workflow =>
    [".github/workflows/staging.yml", ".github/workflows/production.yml"].includes(workflow.path)).map(workflow => workflow.id);
}

const historySchema = z.object({ currentRunId: z.number().int().positive(), runs: z.array(z.object({
  id: z.number().int().positive(), created_at: z.iso.datetime(), conclusion: z.literal("success"),
})) });
export function timingRunIds(input: unknown): number[] {
  const history = historySchema.parse(input);
  return history.runs.filter(run => run.id !== history.currentRunId)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id).map(run => run.id);
}

export function hasTimingArtifact(input: unknown): boolean {
  return z.array(z.object({ name: z.string(), expired: z.boolean() })).parse(input)
    .some(artifact => artifact.name === "ci-timings" && !artifact.expired);
}

if (isDirectExecution(import.meta.url)) {
  const [command, payload, outcomes] = process.argv.slice(2);
  const input: unknown = JSON.parse(payload ?? "");
  let result: unknown;
  if (command === "plan") result = createCiPlan(input);
  else if (command === "workflows") result = registeredTimingWorkflows(input);
  else if (command === "history") result = timingRunIds(input);
  else if (command === "artifact") result = hasTimingArtifact(input);
  else if (command === "publish") result = publishTimings(input, JSON.parse(outcomes ?? ""));
  else if (command === "unit-proof" || command === "proofs" || command === "verify") {
    const plan = input;
    const results: unknown = JSON.parse(outcomes ?? "");
    if (command === "unit-proof") verifyUnitProof(plan, results);
    else if (command === "proofs") verifyProofs(plan, results);
    else verifyCiResults(plan, results);
    result = true;
  } else throw new Error(`Unknown CI plan command: ${command}`);
  process.stdout.write(JSON.stringify(result) + "\n");
}
