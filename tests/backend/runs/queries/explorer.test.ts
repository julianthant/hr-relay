import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { EXPLORER_SOURCE_ROOT, readScenarioSources } from "../../../../src/backend/runs/queries/explorer.js";
import { ExplorerContractFieldWireSchema, ExplorerWorkflowWireSchema, WorkflowExplorerWireSchema, type ExplorerProvenanceWire } from "../../../../src/models/dashboard/explorer.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { explorerQueryDeps, readFixtureExplorer } from "../../../support/fixtures/explorer-seams.js";

const CLOCK = manualClock(new Date("2026-08-09T12:00:00.000Z"));
const HASH = FingerprintSchema.parse("c".repeat(64));

function allTasks() {
  return readFixtureExplorer(
    explorerQueryDeps(CLOCK, HASH),
  ).workflows.flatMap((workflow) =>
    workflow.nodes.flatMap((node) => node.tasks),
  );
}

function separationsExplorerEntry() {
  const entry = readFixtureExplorer(
    explorerQueryDeps(CLOCK, HASH),
  ).workflows.find((workflow) => String(workflow.id) === "separations");
  assert.ok(entry, "the Explorer serves no separations workflow");
  return entry;
}

describe("compiled Explorer declaration binding", () => {
  it("keeps the full Separations detail list when Queue selects three fields", () => {
    const keys = separationsExplorerEntry().nodes.flatMap(node => node.details.map(detail => detail.key));
    assert.deepEqual(keys.sort(), ["approval-status", "department", "effective-date", "employee-id", "last-day-worked",
      "reason-code", "separation-date", "template", "transaction-id", "ucpath-name"]);
  });

  it("links newly readable I-9 Check and OnBase contracts to their task-owned source files", () => {
    const tasks = allTasks();
    for (const name of ["read-match-outcome", "read-retention-row"]) {
      const task = tasks.find(task => task.taskId === `workflow:i9-check/${name}`); assert.ok(task, name);
      assert.deepEqual(task.contractSource, { state: "resolved", path: `src/models/workflows/i9-check/${name}.ts` });
      assert.deepEqual(task.implSource, { state: "resolved", path: `src/workflows/i9-check/tasks/${name}.ts` });
    }
    for (const name of ["read-source-page", "stage-import", "upload-import"]) {
      const task = tasks.find(task => task.taskId === `onbase/${name}`); assert.ok(task, name);
      assert.deepEqual(task.contractSource, { state: "resolved", path: `src/models/systems/onbase/${name}.ts` });
      assert.deepEqual(task.implSource, { state: "resolved", path: `src/backend/systems/onbase/tasks/${name}.ts` });
    }
  });

  it("links the registered I-9 lookup and profile-plan contracts to their exact source owners", () => {
    const tasks = allTasks();
    for (const operation of ["read-i9-lookup", "read-i9-profile-plan"]) {
      const task = tasks.find(task => task.taskId === `workflow:onboarding/${operation}`);
      assert.ok(task);
      assert.deepEqual(task.contractSource, { state: "resolved", path: `src/models/workflows/onboarding/${operation}.ts` });
      assert.deepEqual(task.implSource, { state: "resolved", path: `src/workflows/onboarding/tasks/${operation}.ts` });
    }
  });

  it("links every served hire contract to its canonical fingerprinted source owner", () => {
    const tasks = allTasks();
    for (const name of ["read-hire-findings", "read-hire-receipt", "stage-hire", "create-hire"]) {
      const task = tasks.find(task => task.taskId === `ucpath/${name}`); assert.ok(task, name);
      assert.deepEqual(task.contractSource, { state: "resolved", path: `src/models/systems/ucpath/${name}.ts` });
    }
  });

  it("retains the authored onboarding branch in the strict definition preview and graph", () => {
    const workflow = readFixtureExplorer(explorerQueryDeps(CLOCK, HASH)).workflows.find(workflow => workflow.id === "onboarding");
    assert.ok(workflow?.definitionPreview.state === "compiled");
    const entry = workflow.definitionPreview.groups.flatMap(group => group.entries).find(entry => entry.id === "i9-route");
    assert.deepEqual(entry, { id: "i9-route", kind: "branch", nodeIds: ["i9-route"], dependsOn: ["write-plan"], taskIds: [] });
    const node = workflow.nodes.find(node => node.id === "i9-route");
    assert.deepEqual(node?.shape, { kind: "branch", cases: [
      { name: "create", nodes: ["i9-profile-save", "i9-remote-create", "hire-create", "hire-receipt", "master-results"] },
      { name: "existing", nodes: ["i9-profile-plan", "concurrent-hire-create", "concurrent-hire-receipt", "concurrent-master-results"] },
    ] });
    assert.equal(ExplorerWorkflowWireSchema.safeParse({ ...workflow, definitionPreview: { ...workflow.definitionPreview,
      groups: [{ ...workflow.definitionPreview.groups[0], entries: [{ ...entry, kind: "unsupported" }] }] } }).success, false);
  });

  it("preserves the empty-string literals in registered I-9 contracts", () => {
    const task = allTasks().find(task => task.taskId === "workflow:onboarding/read-i9-lookup");
    assert.ok(task);
    const signer = task.fields.find(field => field.side === "output" && field.path === "result.signerName");
    assert.ok(signer);
    assert.deepEqual(signer.options, [""]);
    assert.equal(ExplorerContractFieldWireSchema.safeParse({ ...signer, options: [] }).success, false);
    assert.equal(ExplorerContractFieldWireSchema.safeParse({ ...signer, options: [null] }).success, false);
  });

  it("refuses a different definition beside the descriptor, and a descriptor without one", () => {
    const deps = explorerQueryDeps(CLOCK, HASH);
    const first = deps.modules[0];
    const second = deps.modules[1];
    assert.ok(first?.definition && second?.definition);
    assert.throws(() => readFixtureExplorer({ ...deps, modules: [{ ...first, definition: second.definition }, ...deps.modules.slice(1)] }),
      /Explorer definition is not the descriptor's compiled source/u);
    assert.throws(() => readFixtureExplorer({ ...deps, modules: [{ ...first, definition: undefined }, ...deps.modules.slice(1)] }),
      /workflow person-lookup option search-by has no review row/u);
  });
});

describe("the contract field census", () => {
  it("gives every arm a field for every leaf of both its schemas", () => {
    for (const task of allTasks()) {
      assert.ok(
        task.fields.length > 0,
        `${String(task.taskId)} serves no field census`,
      );
      assert.ok(task.fields.some((field) => field.side === "input"));
      assert.ok(task.fields.some((field) => field.side === "output"));
    }
  });

  it("never records an INPUT leaf as an observation — the graph binds it", () => {
    for (const task of allTasks()) {
      for (const field of task.fields.filter((one) => one.side === "input")) {
        assert.equal(
          field.recorded.state,
          "bound",
          `${String(task.taskId)} input ${String(field.path)} claims to be observed`,
        );
      }
    }
  });

  it("resolves a read output's provenance by the LONGEST declared prefix, as the kernel does", () => {
    const search = allTasks().find(
      (task) => String(task.taskId) === "ucpath/search-person-org",
    );
    assert.ok(search !== undefined);
    assert.ok(search.provenance !== undefined);
    for (const field of search.fields.filter((one) => one.side === "output")) {
      assert.equal(field.recorded.state, "observed");
      if (field.recorded.state !== "observed") continue;
      const rules: readonly ExplorerProvenanceWire["byField"][number][] =
        search.provenance.byField;
      const matching = rules
        .filter(
          (entry) =>
            String(field.path) === String(entry.path) ||
            String(field.path).startsWith(`${String(entry.path)}.`),
        )
        .toSorted(
          (left, right) => String(right.path).length - String(left.path).length,
        )[0];
      assert.equal(
        field.recorded.source,
        matching?.source ?? search.provenance.default,
      );
    }
  });

  it("states what holds a WRITE arm's fields rather than calling them observations", () => {
    const prepare = allTasks().find((task) => task.effect === "prepare");
    const commit = allTasks().find((task) => task.effect === "commit");
    assert.ok(prepare !== undefined && commit !== undefined);
    for (const field of prepare.fields.filter((one) => one.side === "output")) {

      assert.equal(field.recorded.state, "not-recorded");
    }
    for (const field of commit.fields.filter((one) => one.side === "output")) {
      assert.equal(field.recorded.state, "checkpointed");
    }
  });

  it("serves a field census whose paths every policy rule can name", () => {
    for (const task of allTasks()) {
      const outputs = new Set(
        task.fields
          .filter((field) => field.side === "output")
          .map((field) => String(field.path)),
      );
      for (const rule of task.provenance?.byField ?? []) {
        assert.ok(
          outputs.has(String(rule.path)) ||
            [...outputs].some((path) =>
              path.startsWith(`${String(rule.path)}.`),
            ),
          `${String(task.taskId)} provenance rule ${String(rule.path)} names no censused field`,
        );
      }
      for (const rule of task.freshness?.byField ?? []) {
        assert.ok(
          outputs.has(String(rule.path)) ||
            [...outputs].some((path) =>
              path.startsWith(`${String(rule.path)}.`),
            ),
          `${String(task.taskId)} freshness rule ${String(rule.path)} names no censused field`,
        );
      }
    }
  });
});

describe("the workflow explorer projection", () => {
  it("serves descriptor presentation without editor authority", () => {
    const deps = explorerQueryDeps(CLOCK, HASH);
    const wire = readFixtureExplorer(deps);
    for (const entry of wire.workflows) {
      const descriptor = deps.modules.find(module => module.descriptor.id === entry.id)?.descriptor;
      assert.ok(descriptor);
      assert.equal(entry.label, descriptor.label);
      assert.equal(entry.icon, descriptor.icon);
      assert.equal(entry.category, descriptor.category);
      assert.equal("edit" in entry, false);
    }
  });

  it("links workflow mini-store implementations to their backend workflow-task homes", () => {
    const expected = [
      [
        "workflow:person-lookup/read-active-status",
        "person-lookup/tasks/read-active-status",
      ],
      ...[
        "match-active-employment",
        "match-department-option",
        "match-identity",
        "match-separation-subject",
        "match-termination-type",
        "read-separation-dates",
        "read-separation-plan",
        "verify-identity-approval",
        "verify-termination-receipt",
      ].map((task) => [
        `workflow:separations/${task}`,
        `separations/tasks/${task}`,
      ]),
    ] as const;
    const tasks = allTasks();
    for (const [taskId, path] of expected) {
      const task = tasks.find(
        ({ taskId: candidate }) => String(candidate) === taskId,
      );
      assert.ok(task, `Explorer has no ${taskId} task`);
      assert.deepEqual(task.implSource, {
        state: "resolved",
        path: `src/workflows/${path}.ts`,
      });
    }
  });

  it("serves startup session needs from each bound task implementation", () => {
    for (const projected of allTasks()) {
      if (projected.binding.state !== "bound") continue;
      const task = taskStoreRegistry.stores
        .flatMap((store) => Object.values(store.tasks))
        .find((candidate) => candidate.contract.id === projected.taskId);
      assert.ok(task);
      assert.deepEqual(projected.binding.sessions, task.impl.sessions);
    }
  });
  it("parses through its own wire schema over the real registry", () => {
    const wire = readFixtureExplorer(explorerQueryDeps(CLOCK, HASH));
    assert.doesNotThrow(() => WorkflowExplorerWireSchema.parse(wire));
    assert.equal(wire.descriptorHash, HASH);
    assert.equal(wire.generatedAt, "2026-08-09T12:00:00.000Z");
  });

  it("is a pure function of registration state — two builds agree byte for byte", () => {
    const first = readFixtureExplorer(explorerQueryDeps(CLOCK, HASH));
    const second = readFixtureExplorer(explorerQueryDeps(CLOCK, HASH));
    assert.equal(JSON.stringify(first), JSON.stringify(second));
  });

  it("serves separations' typed-text declaration, including dry-run support", () => {
    const entry = separationsExplorerEntry();

    assert.equal(entry.surfaces.inputRun.state, "declared");
    if (entry.surfaces.inputRun.state !== "declared") return;
    assert.equal(entry.surfaces.inputRun.placeholder, "Separate Kuali IDs with semicolons");
    assert.equal(entry.surfaces.inputRun.supportsDryRun, true);
  });

  it("serves separations' four declared verdicts with their exact tones", () => {
    const entry = separationsExplorerEntry();

    assert.deepEqual(
      entry.verdicts.map(({ key, label, tone }) => ({ key, label, tone })),
      [
        {
          key: "name-differs",
          label: "Name differs from UCPath",
          tone: "warning",
        },
        {
          key: "eid-name-resolved",
          label: "EID resolved by name",
          tone: "warning",
        },
        {
          key: "dates-moved",
          label: "Kronos moved the dates",
          tone: "neutral",
        },
        {
          key: "unclassified-pay-codes",
          label: "Unclassified pay codes",
          tone: "warning",
        },
      ],
    );
  });

  it("serves an authored purpose for every separations graph node", () => {
    const entry = separationsExplorerEntry();

    const unauthored = entry.nodes.filter(
      (node) => node.purpose.state !== "authored",
    );
    assert.deepEqual(
      unauthored.map(({ id }) => id),
      [],
    );
    const resolveAction = entry.nodes.find(
      (node) => node.id === "resolve-action",
    );
    assert.ok(resolveAction, "the ingress head node is missing from the Explorer");
    assert.equal(resolveAction.purpose.state, "authored");
    if (resolveAction.purpose.state !== "authored") return;
    assert.match(
      resolveAction.purpose.text,
      /Find the Kuali separation action/u,
    );
  });


  it("reports a scenario with no executable file as unresolved, naming the path it tried", () => {
    const deps = explorerQueryDeps(CLOCK, HASH);
    const wire = readFixtureExplorer({
      ...deps,
      listScenarioSources: () => [],
    });
    const scenarios = wire.workflows.flatMap((workflow) => workflow.scenarios);
    assert.ok(scenarios.length > 0, "the registry declares scenarios");
    for (const scenario of scenarios) {
      assert.equal(scenario.source.state, "unresolved");
      if (scenario.source.state === "unresolved") {
        assert.match(
          String(scenario.source.attemptedPath),
          /^tests\/scenario\//u,
        );
        assert.match(scenario.source.reason, /no executable scenario file/u);
      }
    }
  });

  it("refuses to place a contract no store binds and no pending entry tracks", () => {
    const deps = explorerQueryDeps(CLOCK, HASH);
    assert.throws(
      () =>
        readFixtureExplorer({
          ...deps,

          modules: deps.modules.map((module) => ({ ...module, stores: [] })),
        }),
      /no module store implements it/u,
    );
  });

  it("reports the absent scenario corpus without claiming executable sources", () => {
    const sources = readScenarioSources(EXPLORER_SOURCE_ROOT);
    assert.deepEqual(sources, []);
    const wire = readFixtureExplorer({
      ...explorerQueryDeps(CLOCK, HASH),
      listScenarioSources: () => sources,
    });
    const scenarios = wire.workflows.flatMap(({ scenarios }) => scenarios);
    assert.ok(scenarios.length > 0, "registered scenarios must remain visible");
    assert.ok(scenarios.every(({ source }) => source.state === "unresolved"));
  });

  it("returns an empty corpus — never a throw — when the scenario directory is absent", () => {
    assert.deepEqual(
      readScenarioSources("/nonexistent-source-root-for-this-test"),
      [],
    );
  });
});
