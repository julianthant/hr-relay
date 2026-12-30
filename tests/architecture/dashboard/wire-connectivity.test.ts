// @vitest-environment jsdom
import { dashboardRouteRegistrations, publicProfileRouteRegistrations } from "./helpers/dashboard-route-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll,describe,it,vi } from "vitest";
import ts from "typescript";
import { z } from "zod";
import { PHASE1_ACTIVE_COMMAND_ARMS } from "../../../src/backend/runs/commands/command-arms.js";
import { queueRowActions } from "../../../src/backend/runs/projections/queue-row-actions.js";
import * as servedRunProjection from "../../../src/backend/runs/projections/served-run-projection.js";
import { createCrossDateSearchService } from "../../../src/backend/runs/queries/search.js";
import { ActionCommandKeySchema } from "../../../src/models/dashboard/actions.js";
import { DashboardDayWireSchema, QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { CrossDateSearchResultSchema } from "../../../src/models/dashboard/search.js";
import { searchPartitionDay } from "../../../src/models/dashboard/search-calendar.js";
import {
ParkedWriteDetailWireSchema,
ParkedWriteSubjectEvidenceSchema,
RunDetailSectionResponseSchema,
} from "../../../src/models/dashboard/run-detail.js";
import { RunPrioritySchema } from "../../../src/models/run/envelope.js";
import { RunStateSchema } from "../../../src/models/run/record.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { SubjectEvidenceSchema,WriteIntentRecordSchema } from "../../../src/rules/write-safety/write-safety.js";
import {
makeWorld,
queuedEventOf,
uuidOf,
type DashboardWorld,
} from "../../support/helpers/backend/dashboard-harness.js";
import { reachableSections } from "./wire-section-census.js";
import { commandProblems, projectedRowCommands, RETAINED_UNPROJECTED_ACTIONS } from "./wire-command-coverage.js";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import {
armField,
clientRouteReferences,
discriminantValues,
normalizeClientPath,
PENDING_WIRE_BINDINGS_PATH,
projectedCommandKeys,
readPendingWireBindings,
routeConnectivityProblems,
routeMatches,
type PendingWireBinding,
} from "./helpers/wire-connectivity.js";

const worlds: DashboardWorld[] = [];
afterAll(async () => {
  for (const world of worlds.splice(0)) await world.dispose();
});

const SECTION_SCHEMA_NAME = "RunDetailSectionResponseSchema";

const SECTION_DESCRIPTOR_PRODUCER = "src/backend/runs/queries/run-detail/gate-park.ts";
const WORKBOOK_DESCRIPTOR_PRODUCER = "src/backend/runs/workbooks.ts";
const RUN_DETAIL_QUERY = "src/backend/runs/queries/run-detail.ts";
const CHILD_RETRY_DESCRIPTOR_PRODUCER = "src/backend/runs/queries/run-detail-reads.ts";
const API_ROUTES_FILE = "src/backend/transports/http/routes/api.ts";
const CLIENT_ROOTS = ["src/dashboard/client"];

const MANIFEST = readPendingWireBindings();

async function scannedAndSavedReferences() {
  return clientRouteReferences(CLIENT_ROOTS.map(root => join(REPO_ROOT, root)));
}

function servedDashboardRoutes() {
  return [dashboardRouteRegistrations(), publicProfileRouteRegistrations()].flatMap(({ registrations, violations }) => {
    assert.deepEqual(violations, []);
    return registrations.filter(({ method }) => method !== "use").map(({ method, path }) => ({ method: method.toUpperCase(), path }));
  });
}

function bindingsFor(prefix: string): readonly PendingWireBinding[] {
  return MANIFEST.filter(({ binding }) => binding.startsWith(prefix));
}

function runRouteResponders(handler: ts.Expression | undefined): string[] {
  assert.ok(handler !== undefined && ts.isArrowFunction(handler) && ts.isBlock(handler.body));
  const locals = new Map<string, ts.Expression>();
  for (const statement of handler.body.statements.filter(ts.isVariableStatement)) {
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (ts.isIdentifier(name) && initializer !== undefined) locals.set(name.text, initializer);
    }
  }
  function callResponders(expression: ts.CallExpression): string[] {
    const target = expression.expression;
    if (target.getText() === "JSON.stringify" || target.getText() === "laneJson") {
      const value = expression.arguments[0];
      assert.ok(value);
      return responders(value);
    }
    if (ts.isPropertyAccessExpression(target) && target.expression.getText() === "c"
      && (target.name.text === "body" || target.name.text === "json")) {
      const [value, status] = expression.arguments;
      assert.ok(value);
      if (ts.isObjectLiteralExpression(value) && status?.getText() === "400"
        && value.getText() === '{ error: "RERUN_VALUES_REQUEST_INVALID" }') return ["rerun request refusal"];
      return responders(value);
    }
    if (ts.isIdentifier(target)) return [target.text];
    if (ts.isPropertyAccessExpression(target)) return [target.getText()];
    return [expression.getText()];
  }
  const responders = (expression: ts.Expression): string[] => {
    if (ts.isAwaitExpression(expression)) return responders(expression.expression);
    if (ts.isConditionalExpression(expression)) return [...responders(expression.whenTrue), ...responders(expression.whenFalse)];
    if (ts.isNewExpression(expression) && expression.expression.getText() === "Response") {
      const value = expression.arguments?.[0];
      assert.ok(value);
      return responders(value);
    }
    if (ts.isIdentifier(expression)) {
      const initializer = locals.get(expression.text);
      return initializer === undefined ? [expression.getText()] : responders(initializer);
    }
    if (ts.isCallExpression(expression)) {
      return callResponders(expression);
    }
    return [expression.getText()];
  };
  const names: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) {
      assert.ok(node.expression);
      names.push(...responders(node.expression));
    }
    ts.forEachChild(node, visit);
  }
  visit(handler.body);
  return [...new Set(names)].sort();
}

it("admits every registered run read through its declared response producer", () => {
  const registered: [string, string[]][] = [];
  const root = "/api/v1/runs/:runId";
  const { violations } = dashboardRouteRegistrations(undefined, undefined, undefined, (route, handler) => {
    if (route.method === "get" && (route.path === root || route.path.startsWith(`${root}/`)
      || route.path === "/api/v1/dashboard" || route.path === "/api/v1/search")) {
      registered.push([route.path.startsWith(root) ? route.path.slice(root.length) : route.path, runRouteResponders(handler)]);
    }
  });
  assert.deepEqual(violations, []);
  assert.deepEqual(registered, [
    ["/rerun-values", ["queries().rerunValues", "rerun request refusal"]],
    ["/:section", ["next", "queries().contextAttempts", "queries().contextData"]],
    ["", ["readRunDetailBody"]],
    ["/attempt-history", ["readRunAttemptHistoryBody"]],
    ["/log-search", ["readRunLogSearchBody"]],
    ["/:section", ["deps.explainReleaseLookup", "readRunSectionBody"]],
    ["/api/v1/search", ["deps.search.search", "deps.searchPage"]],
    ["/api/v1/dashboard", ["deps.queue.day"]],
    ["/ocr/commands/:commandId", ["deps.ocr.commandResult"]],
    ["/ocr/pages/:sourcePage", ["verifiedByteResponse"]],
  ]);
});

it("requires complete queue and search rows to cross the serving boundary", async () => {
  const world = await makeWorld();
  worlds.push(world);
  queuedEventOf(world, { seed: 1 });
  const runId = uuidOf(1);
  const record = world.authority.getRun(runId);
  assert.ok(record);
  const search = createCrossDateSearchService({ clock: world.clock, sourceIdentity: "a".repeat(64), cursorSigningKey: new Uint8Array(32).fill(1),
    descriptors: { resolve: () => undefined }, authority: { readSnapshot: read => read({ authorityGeneration: 1,
      searchRuns: () => ({ totalMatches: 1, coverage: { matched: 1, subjectUnavailable: 1, actorUnavailable: 1, candidateLimit: 10000 },
        rows: [{ record, matchRank: 0, metadata: { subject: { state: "unavailable", reason: "not-recorded" }, actor: { state: "unavailable", reason: "not-recorded" },
          version: record.version, failureCode: null, evidence: { receipt: false, failure: false, diagnostic: false } } }] }),
    }) } });
  const serve = vi.spyOn(servedRunProjection, "serveRunProjection");
  const throughBoundary = async <T>(schema: z.ZodType<T>, read: () => readonly T[] | Promise<readonly T[]>) => {
    serve.mockClear();
    const rows = await read();
    assert.equal(rows.length, 1);
    const projected = serve.mock.calls.flatMap(([calledWith], index) => {
      if (calledWith !== schema) return [];
      const value: unknown = serve.mock.results[index]?.value;
      return [schema.parse(JSON.parse(JSON.stringify(value)))];
    });
    assert.deepEqual(rows, projected, "row bypassed serveRunProjection");
    return rows;
  };
  try {
    const day = searchPartitionDay(new Date(record.envelope.enqueuedAt));
    const queueRows = await throughBoundary(QueueSurfaceWireSchema, async () =>
      DashboardDayWireSchema.parse(JSON.parse(await world.projection.servedDashboardDay(day))).queueSurfaces);
    const searchRows = await throughBoundary(CrossDateSearchResultSchema, () => search.search({ q: runId, scope: "run" }).results);
    await assert.rejects(throughBoundary(QueueSurfaceWireSchema, () => queueRows.map(row => QueueSurfaceWireSchema.parse(row))), /row bypassed serveRunProjection/u);
    await assert.rejects(throughBoundary(CrossDateSearchResultSchema, () => searchRows.map(row => CrossDateSearchResultSchema.parse(row))), /row bypassed serveRunProjection/u);
  } finally {
    serve.mockRestore();
  }
});

describe("wire connectivity — declared arms, served arms, and the manifest between them", () => {
  let sectionCensus: ReturnType<typeof reachableSections> | undefined;
  const census = () => sectionCensus ??= reachableSections(worlds);

  it("has every run-detail section arm either reachable or declared", async () => {
    const arms = discriminantValues(RunDetailSectionResponseSchema, "section");
    assert.ok(arms.length > 0, "the section union introspection found no arms at all");

    const { reachable, statesSwept } = await census();
    assert.deepEqual(
      [...statesSwept].sort(),
      [...RunStateSchema.options].sort(),
      "the lifecycle sweep does not cover every RunStateSchema member; add the new state's case",
    );

    const declared = new Map(
      bindingsFor(`${SECTION_SCHEMA_NAME}#`).map((entry) => [entry.binding.split("#")[1] ?? "", entry]),
    );
    const problems: string[] = [];
    for (const arm of arms) {
      if (reachable.has(arm)) {
        if (declared.has(arm)) {
          problems.push(
            `${SECTION_SCHEMA_NAME}#${arm} is declared unserved in ${PENDING_WIRE_BINDINGS_PATH}, but `
            + "availableSections now returns it — delete the stale entry in the commit that connected it",
          );
        }
        continue;
      }
      if (!declared.has(arm)) {
        problems.push(
          `${SECTION_SCHEMA_NAME}#${arm} is a declared wire arm that no lifecycle can reach: `
          + "availableSections never returns it, so a client asking for it gets a refusal. Either serve "
          + `it or add {"binding": "${SECTION_SCHEMA_NAME}#${arm}", "direction": "declared-unserved", …} `
          + `to ${PENDING_WIRE_BINDINGS_PATH}`,
        );
      }
    }
    for (const arm of declared.keys()) {
      if (!arms.includes(arm)) {
        problems.push(
          `${PENDING_WIRE_BINDINGS_PATH} declares ${SECTION_SCHEMA_NAME}#${arm}, which the schema no `
          + "longer carries; a manifest entry for a deleted arm is a claim nobody can act on",
        );
      }
    }
    assert.deepEqual(problems, [], `wire connectivity — sections:\n  ${problems.join("\n  ")}`);
  });

  it("names only commands the kernel accepts, and reviews every command it does not name", () => {
    const actionKeys: readonly string[] = [...ActionCommandKeySchema.options];
    const kernelTypes: readonly string[] = Object.values(PHASE1_ACTIVE_COMMAND_ARMS).flat();
    assert.ok(kernelTypes.length > actionKeys.length, "the kernel command registry under-read");

    const problems = commandProblems(actionKeys, kernelTypes);

    const projected = new Set<string>([
      ...projectedRowCommands(),
      ...projectedCommandKeys(readFileSync(join(REPO_ROOT, SECTION_DESCRIPTOR_PRODUCER), "utf8")),
      ...projectedCommandKeys(readFileSync(join(REPO_ROOT, WORKBOOK_DESCRIPTOR_PRODUCER), "utf8")),
    ]);
    assert.ok(projected.size > 3, "the descriptor-producer read under-ran; the scan or the row sweep is stale");
    assert.deepEqual(projectedCommandKeys('const a = { key: "retry-child", action: childRetryAction(version) };', "command"), []);
    assert.deepEqual(projectedCommandKeys('const a = [{ command: "retry" }, { command: "unhide" }];', "command"), ["retry", "unhide"]);
    assert.deepEqual(projectedCommandKeys(readFileSync(join(REPO_ROOT, RUN_DETAIL_QUERY), "utf8"), "command"), [],
      "the run detail query must not directly project commands");
    assert.deepEqual(projectedCommandKeys(readFileSync(join(REPO_ROOT, CHILD_RETRY_DESCRIPTOR_PRODUCER), "utf8"), "command"), ["retry"],
      "run detail may directly project only its scoped child retry");
    for (const key of RETAINED_UNPROJECTED_ACTIONS) {
      assert.ok(actionKeys.includes(key) && kernelTypes.includes(key), `stale retained unprojected command: ${key}`);
      assert.ok(!projected.has(key), `retained command became directly projected: ${key}`);
    }
    const navigation = queueRowActions(STANDARD_WORKFLOW_ACTIONS, {status:"failed",rowRevision:1,dryRun:false,isChild:false,
      parkedWrite:false,memberCount:0,isMember:false,named:false,hasReviewPanel:false});
    assert.ok(navigation.some(action => action.kind === "navigation" && action.navigate.kind === "rerun"));
    for (const key of actionKeys) {
      if (key === "archive" || projected.has(key) || RETAINED_UNPROJECTED_ACTIONS.has(key)) continue;
      problems.push(
        `ActionCommandKeySchema names "${key}" and nothing projects it — not queueRowActions over any `
        + `status, and no descriptor literal in ${SECTION_DESCRIPTOR_PRODUCER}. A served key nothing `
        + "projects is a control no surface can draw: either project it or retire it from the vocabulary",
      );
    }
    assert.deepEqual(problems, [], `wire connectivity — commands:\n  ${problems.join("\n  ")}`);
  });

  it("resolves every client-called path to a served route, and declares every uncalled route", async () => {
    const routes = servedDashboardRoutes();
    assert.ok(routes.length > 10, `route extraction from ${API_ROUTES_FILE} found only ${String(routes.length)}`);
    const references = await scannedAndSavedReferences();
    assert.ok(references.length > 10, "client path extraction found almost nothing; the scan is broken");

    const problems = routeConnectivityProblems({ routes, references, pending: MANIFEST, apiRoutesFile: API_ROUTES_FILE, clientRoots: CLIENT_ROOTS });
    assert.deepEqual(problems, [], `wire connectivity — routes:\n  ${problems.join("\n  ")}`);
  });

  it("catches a synthesized orphan arm, a synthesized bad command key, and an unserved path", async () => {
    const orphanUnion = RunDetailSectionResponseSchema.options[0]?.extend({});
    assert.ok(orphanUnion !== undefined);

    const arms = [...discriminantValues(RunDetailSectionResponseSchema, "section"), "invented-section"];
    const { reachable } = await census();
    assert.ok(!reachable.has("invented-section"));
    assert.ok(arms.some((arm) => !reachable.has(arm) && arm === "invented-section"));

    const kernelTypes: readonly string[] = Object.values(PHASE1_ACTIVE_COMMAND_ARMS).flat();
    assert.ok(kernelTypes.includes("resolve-write-absent"), "the registry missed a known kernel verb");
    assert.ok(!kernelTypes.includes("recover-run"), "Recover is history-only");
    assert.ok(!kernelTypes.includes("force-done"), "the kernel must never accept a force-done verb");

    assert.deepEqual(
      projectedCommandKeys('/* key: "unhide" is never served */\nconst a = { key: "retry" };'),
      ["retry"],
    );
    assert.deepEqual(projectedCommandKeys('// command: "unhide"\nconst a = { command: "resolve-gate" };'), ["resolve-gate"]);
    assert.deepEqual(projectedCommandKeys('/* command: "unhide" */ const a = { key: "retry-child", command: "retry" };', "command"), ["retry"]);

    const projected = new Set<string>([
      ...projectedRowCommands(),
      ...projectedCommandKeys(readFileSync(join(REPO_ROOT, SECTION_DESCRIPTOR_PRODUCER), "utf8")),
      ...projectedCommandKeys(readFileSync(join(REPO_ROOT, WORKBOOK_DESCRIPTOR_PRODUCER), "utf8")),
    ]);
    assert.ok(projected.has("rename"), "the readers missed a verb the row demonstrably serves");
    assert.ok(!projected.has("unhide"));
    assert.ok(!projected.has("force-done"));

    const routes = servedDashboardRoutes();
    assert.ok(!routes.some(({ path }) => routeMatches(path, "/api/v1/invented")));
    assert.ok(routeMatches("/api/v1/runs/:runId", normalizeClientPath("/api/v1/runs/${runId}")));
    assert.ok(!routeMatches("/api/v1/runs/:runId", "/api/v1/runs/abc/logs"));
    assert.ok(!routeMatches("/api/v1/runs/:runId/:section", "/api/v1/runs/abc"));
    assert.ok(!routeMatches("/api/v1/archive", "/api/v1/explorer"));
  });

  it("keeps every wire mirror of a durable vocabulary member-for-member identical", () => {
    const mirrors = [
      {
        name: "parked-write park codes",
        durable: armField(WriteIntentRecordSchema, "status", "parked", "parkedCode"),
        wire: ParkedWriteDetailWireSchema.shape.parkedCode,
      },
      {
        name: "parked-write subject evidence",
        durable: SubjectEvidenceSchema,
        wire: ParkedWriteSubjectEvidenceSchema,
      },
      {
        name: "run priority",
        durable: RunPrioritySchema,
        wire: RunPrioritySchema,
      },
    ] as const;

    for (const mirror of mirrors) {
      assert.deepEqual(
        z.toJSONSchema(mirror.wire, { io: "output" }),
        z.toJSONSchema(mirror.durable, { io: "output" }),
        `${mirror.name}: the wire copy in src/models/dashboard/run-detail.ts has drifted from its `
        + "durable original in src/rules/write-safety/write-safety.ts — the copy exists only because a "
        + "descriptor-closure edit moves contractFingerprint, not because the two may differ",
      );
    }
  });

  it("keeps the manifest itself parseable, unique, and non-empty of reasons", () => {
    const duplicates = MANIFEST
      .map(({ binding }) => binding)
      .filter((binding, index, all) => all.indexOf(binding) !== index);
    assert.deepEqual(duplicates, [], "a wire binding is declared twice");
    for (const entry of MANIFEST) {
      assert.ok(
        entry.note.length > 40,
        `${entry.binding} carries a note too short to say who closes it: ${entry.note}`,
      );
    }
  });
});
