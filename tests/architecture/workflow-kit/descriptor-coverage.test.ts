import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bundleViolations, stepBundleViolations, withBundleBreach } from "./descriptor-bundle.js";
import { unsafeHelperImports } from "../../support/fixtures/workflow-layout-fixtures.js";
import { detailFixture, harnessFixture, noTimelineFixture, pendingTask } from "./descriptor-specimens.js";
import { describe, it } from "vitest";
import { z } from "zod";
import {
  DESCRIPTORS,
  CHILD_ONLY_WORKFLOW_MODULES,
  INTAKE_PROJECTIONS,
  SERVER_REGISTRY,
  WORKFLOW_MODULES,
  WORKFLOW_IDS_BY_CODE,
  WORKFLOW_ROLES,
  auditImplBindings,
  readPendingImplBindings,
} from "../../../src/backend/app/registries/workflow-registry.js";
import {
  auditWorkflowCodes,
  auditWorkflowModuleBindings,
  auditWorkflowModuleRoles,
  intakeProjectionRegistry,
  workflowCodeRegistry,
  workflowRoleRegistry,
} from "../../../src/workflow-kit/validation/workflow-module-audit.js";
import { STEP_PROOF_MODULES } from "../../../src/backend/app/registries/step-proof-modules.js";
import { defineWorkflowDescriptor, workflowProjections } from "../../../src/workflow-kit/workflow.js";
import type { AnyWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { CANONICAL_FIELDS } from "../../../src/models/fields/registry.js";
import { BrowserSystemIdSchema, TraceIdSchema } from "../../../src/rules/identity/ids.js";
import { defineIntakeProjection } from "../../../src/models/intake/projection.js";
import { ICON_NAMES, WorkflowCodeSchema } from "../../../src/models/workflow/presentation.js";
import { WorkflowModuleRoleSchema, defineWorkflowRole } from "../../../src/workflow-kit/validation/module-role.js";
import { collectSourceClosure } from "../../../scripts/build/workflow-source.js";
import { taskStoreRegistry } from "../../../src/backend/app/registries/task-registry.js";
import { fixtureDescriptor } from "../../support/fixtures/descriptor-fixtures.js";
import {
  INTAKE_FIXTURE_WORKFLOW_ID,
  intakeFixtureDescriptor,
  intakeFixtureProjection,
} from "../../support/fixtures/intake-workflow-fixture.js";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";
import { isStepHelperPath, workflowSourcePath } from "../../../src/workflow-kit/validation/source-layout.js";

const ALL: readonly AnyWorkflowDescriptor[] = [...DESCRIPTORS, ...CHILD_ONLY_WORKFLOW_MODULES.map(module => module.descriptor), fixtureDescriptor];

describe("descriptor coverage", () => {
  it("keeps ids, codes, and icons unique and closed across every registered descriptor", () => {
    const ids = [...ALL, ...STEP_PROOF_MODULES.map(module => module.descriptor)].map(({ id }) => String(id));
    const codes = ALL.map(({ code }) => code);
    assert.equal(new Set(ids).size, ids.length, "workflow ids must be unique");
    assert.equal(new Set(codes).size, codes.length, "trace codes must be unique");
    for (const descriptor of ALL) {
      assert.match(descriptor.code, /^[a-z0-9]{2}$/, String(descriptor.id));
      assert.ok(ICON_NAMES.includes(descriptor.icon), String(descriptor.id));
      assert.ok(descriptor.version >= 1, String(descriptor.id));
      assert.match(descriptor.contractFingerprint, /^[0-9a-f]{64}$/, String(descriptor.id));
    }
  });

  it("derives every registry key from the one module tuple, in both directions", () => {
    const moduleIds = WORKFLOW_MODULES.map((module) => String(module.descriptor.id)).sort();
    const descriptorIds = DESCRIPTORS.map(({ id }) => String(id)).sort();
    assert.deepEqual(moduleIds, descriptorIds);
    assert.equal(new Set(moduleIds).size, moduleIds.length);
    assert.equal(WORKFLOW_MODULES.length, DESCRIPTORS.length);
    assert.deepEqual(Object.keys(SERVER_REGISTRY).sort(), descriptorIds);
  });

  it("declares one role per module, every chunk harness naming a registered composition", () => {
    const roleSpecimens = [...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES, ...STEP_PROOF_MODULES];
    assert.deepEqual(auditWorkflowModuleRoles(roleSpecimens), []);
    for (const module of roleSpecimens) {
      assert.ok(
        WorkflowModuleRoleSchema.safeParse(module.role).success,
        `${String(module.descriptor.id)} must declare a role the closed union admits`,
      );
    }
    assert.deepEqual(
      Object.keys(WORKFLOW_ROLES).sort(),
      WORKFLOW_MODULES.map((module) => String(module.descriptor.id)).sort(),
    );

    const { harness, composition } = harnessFixture();

    const dangling = auditWorkflowModuleRoles(
      roleSpecimens.filter((module) => module !== composition),
    );
    assert.match(dangling.join("\n"), /which is not a registered workflow/);
    assert.match(dangling.join("\n"), new RegExp(String(harness.descriptor.id)));

    const notAComposition = auditWorkflowModuleRoles(roleSpecimens.map((module) =>
      module === composition
        ? { descriptor: module.descriptor, role: defineWorkflowRole({ kind: "standalone" }) }
        : module));
    assert.match(notAComposition.join("\n"), /whose own role is standalone rather than composition/);

    assert.throws(
      () => workflowRoleRegistry(roleSpecimens.filter((module) => module !== composition)),
      /which is not a registered workflow/,
    );
    assert.doesNotThrow(() => workflowRoleRegistry(roleSpecimens));
  });

  it("refuses a chunk harness whose step its composition does not declare", () => {
    const roleSpecimens = [...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES, ...STEP_PROOF_MODULES];
    const { harness, composition } = harnessFixture();
    const compositionId = String(composition.descriptor.id);
    const declaredKeys = composition.descriptor.timeline.map((category) => category.key);

    assert.deepEqual(auditWorkflowModuleRoles(roleSpecimens), []);
    for (const module of roleSpecimens) {
      if (module.role.kind !== "chunk-harness") continue;
      const role = module.role;
      const owner = [...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES].find(candidate => candidate.descriptor.id === role.of);
      assert.ok(owner !== undefined, `${String(module.descriptor.id)} requires its registered composition`);
      assert.equal(owner.role.kind, "composition");
      assert.ok(
        owner.descriptor.timeline.map(({ key }) => key).includes(role.step),
        `${String(module.descriptor.id)} must name a step ${String(role.of)} declares`,
      );
    }

    const unknownStep = auditWorkflowModuleRoles(roleSpecimens.map((module) =>
      module === harness
        ? {
          descriptor: module.descriptor,
          role: defineWorkflowRole({ kind: "chunk-harness", of: compositionId, step: "no-such-step" }),
        }
        : module));
    assert.match(unknownStep.join("\n"), new RegExp(String(harness.descriptor.id)));
    assert.match(unknownStep.join("\n"), /no-such-step/);
    assert.match(unknownStep.join("\n"), new RegExp(declaredKeys[0] ?? "unreachable"));

    const { standalone, standaloneNodeIds, derivedKey } = noTimelineFixture();
    assert.ok(
      derivedKey !== undefined && standaloneNodeIds.includes(derivedKey),
      "the no-timeline specimen's derived category keys ARE its node ids",
    );
    const noTimeline = auditWorkflowModuleRoles([
      { descriptor: standalone.descriptor, role: defineWorkflowRole({ kind: "composition" }) },
      {
        descriptor: harness.descriptor,
        role: defineWorkflowRole({
          kind: "chunk-harness",
          of: String(standalone.descriptor.id),
          step: derivedKey,
        }),
      },
    ]);
    assert.match(noTimeline.join("\n"), /declares no timeline steps; a harness cannot be a step of it/);

    assert.throws(
      () => workflowRoleRegistry(roleSpecimens.map((module) =>
        module === harness
          ? {
            descriptor: module.descriptor,
            role: defineWorkflowRole({ kind: "chunk-harness", of: compositionId, step: "no-such-step" }),
          }
          : module)),
      /no-such-step/,
    );
  });

  it("declares one unique short code per workflow, and every code composes a legal trace id", () => {
    assert.deepEqual(auditWorkflowCodes(DESCRIPTORS), []);
    for (const descriptor of DESCRIPTORS) {
      assert.ok(
        WorkflowCodeSchema.safeParse(descriptor.code).success,
        `${String(descriptor.id)} declares code ${descriptor.code}, which is not two to four lowercase letters`,
      );
      assert.ok(
        TraceIdSchema.safeParse(`${descriptor.code}-000619-4ebf`).success,
        `${String(descriptor.id)}'s code cannot compose a trace id`,
      );
    }
    assert.deepEqual(
      Object.values(WORKFLOW_IDS_BY_CODE).sort(),
      DESCRIPTORS.map((descriptor) => String(descriptor.id)).sort(),
    );

    const [first, second] = DESCRIPTORS;
    if (first === undefined || second === undefined) {
      throw new Error("the code fixtures require at least two registered workflows");
    }
    const collided = DESCRIPTORS.map((descriptor) =>
      descriptor === second ? { ...descriptor, code: first.code } : descriptor);
    const violations = auditWorkflowCodes(collided);
    assert.match(violations.join("\n"), /a short code names exactly one workflow/);
    assert.match(violations.join("\n"), new RegExp(String(second.id)));
    assert.throws(() => workflowCodeRegistry(collided), /a short code names exactly one workflow/);
    assert.doesNotThrow(() => workflowCodeRegistry(DESCRIPTORS));
  });

  it("resolves every contract's placement, example, freshness, and provenance", () => {
    for (const descriptor of ALL) {
      const { contracts, steps } = workflowProjections(descriptor);
      assert.ok(contracts.length > 0, String(descriptor.id));
      for (const contract of contracts) {
        assert.equal(contract.output.safeParse(contract.example).success, true, String(contract.id));
        if (contract.effect === "read") {
          assert.ok(contract.freshness.defaultMaxAgeMs >= 0, String(contract.id));
          assert.ok(["live", "derived"].includes(contract.provenance.default), String(contract.id));
        }
        if (contract.effect === "commit") {
          assert.ok(contract.writeSafety.idempotency.probe.effect === "read", String(contract.id));
        }
      }
      for (const step of steps) {
        if (step.kind === "prepare" || step.kind === "commit") {
          assert.ok(step.key.endsWith(`/${step.kind}`), step.key);
        }
      }
    }
  });

  it("derives the browser-system union from contract prefixes rather than a hand list", () => {
    for (const descriptor of ALL) {
      const { contracts, systems } = workflowProjections(descriptor);
      const expected = [...new Set(contracts
        .map((contract) => String(contract.id).slice(0, String(contract.id).indexOf("/")))
        .filter((prefix) => BrowserSystemIdSchema.safeParse(prefix).success))].sort();
      assert.deepEqual([...systems], expected, String(descriptor.id));
      for (const system of systems) {
        assert.equal(BrowserSystemIdSchema.safeParse(system).success, true, system);
      }
    }
  });

  it("keeps node ids unique and every child-run target concretely typed", () => {
    for (const descriptor of ALL) {
      const ids = descriptor.nodes.map((node) => String(node.id));
      assert.equal(new Set(ids).size, ids.length, String(descriptor.id));
      for (const node of descriptor.nodes) {
        if (node.kind !== "child-run") continue;
        const target: unknown = Reflect.get(node, "target");
        assert.ok(target !== null && typeof target === "object", String(node.id));
        const input: unknown = Reflect.get(target, "input");
        const result: unknown = Reflect.get(target, "result");
        assert.ok(input instanceof z.ZodType, `${String(node.id)} target lost its input schema`);
        assert.ok(result instanceof z.ZodType, `${String(node.id)} target lost its result schema`);
      }
    }
  });

  it("keeps every descriptor module's value-import closure bundle-safe", () => {
    const importsByHash = new Map<string, readonly string[]>();
    for (const module of [...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES, ...STEP_PROOF_MODULES]) {
      const entry = workflowSourcePath(String(module.descriptor.id), module.role);
      assert.deepEqual(bundleViolations(entry, REPO_ROOT, importsByHash), [], entry);
    }
    for (const helper of gitVisibleFiles(["src/workflows"]).filter(isStepHelperPath)) {
      assert.deepEqual(bundleViolations(helper, REPO_ROOT, importsByHash), [], helper);
    }
    const breach = bundleViolations("src/backend/app/registries/workflow-registry.ts", REPO_ROOT, importsByHash);
    assert.ok(breach.length > 0, "a module reaching outside the bundle-safe roots must be caught");
  });
  it("rejects a workflow value closure reaching backend runtime", () => {
    withBundleBreach("backend", root => {
      assert.match(
        bundleViolations("src/workflows/probe/workflow.ts", root).join("\n"),
        /reaches src\/backend\/runtime\/engine\.ts, which is outside the bundle-safe roots/u,
      );
    });
  });
  it("rejects a workflow value closure reaching a browser-system task", () => {
    withBundleBreach("system", root => {
      assert.match(
        bundleViolations("src/workflows/probe/workflow.ts", root).join("\n"),
        /reaches src\/backend\/systems\/crm\/tasks\/read\.ts, which is outside the bundle-safe roots/u,
      );
    });
  });

  it("rejects a step that reaches a browser driver through a private helper", () => {
    assert.match(stepBundleViolations('import "../../../../backend/systems/crm/driver.js";'),
      /reaches src\/backend\/systems\/crm\/driver\.ts, which is outside the bundle-safe roots/u);
  });

  it.each(unsafeHelperImports)("rejects a private helper loading %s", (source, expected) => {
    assert.match(stepBundleViolations(source), expected);
  });

  it("tracks every unbound contract explicitly, in both directions", () => {
    assert.deepEqual(auditImplBindings(readPendingImplBindings(REPO_ROOT)), []);
    const bindings = readPendingImplBindings(REPO_ROOT);
    assert.deepEqual(bindings.tasks, [], "1f binds every registered Phase-1 contract");
    const stale = auditImplBindings({
      ...bindings,
      tasks: [...bindings.tasks, pendingTask("kuali/read-requisition", "fixture — no descriptor uses this contract")],
    });
    assert.match(stale.join("\n"), /no registered descriptor uses/);

    const nowBound = auditImplBindings({
      ...bindings,
      tasks: [...bindings.tasks, pendingTask("ucpath/search-person-org", "fixture — a registered store implements this contract today")],
    });
    assert.match(nowBound.join("\n"), /which a store now implements — delete the entry/);

    const module = WORKFLOW_MODULES[0];
    if (module === undefined) throw new Error("module fixture requires Person Lookup");
    const missing = auditWorkflowModuleBindings([{
      descriptor: module.descriptor,
      stores: module.stores.filter(({ namespace }) => namespace !== "crm"),
    }]);
    assert.match(missing.join("\n"), /missing store crm/);
    assert.match(missing.join("\n"), /cannot resolve its exact contract crm\/search-onboarding-records/);
    const extraStore = taskStoreRegistry.stores.find(({ namespace }) => namespace === "onbase");
    if (extraStore === undefined) throw new Error("module fixture requires OnBase store");
    const extra = auditWorkflowModuleBindings([{
      descriptor: module.descriptor,
      stores: [...module.stores, extraStore],
    }]);
    assert.match(extra.join("\n"), /lists extra store onbase/);
  });

  it("refuses an intake projection built over a COPY of the descriptor's input schema", () => {
    assert.deepEqual(
      Object.keys(intakeProjectionRegistry([{
        descriptor: intakeFixtureDescriptor,
        intake: intakeFixtureProjection,
      }])),
      [INTAKE_FIXTURE_WORKFLOW_ID],
    );
    const copied = z.strictObject({
      emplId: CANONICAL_FIELDS.eid.schema,
      effectiveDate: CANONICAL_FIELDS.effectiveDate.schema,
    });
    assert.throws(
      () => intakeProjectionRegistry([{
        descriptor: intakeFixtureDescriptor,
        intake: defineIntakeProjection(copied, {
          emplId: CANONICAL_FIELDS.eid,
          effectiveDate: CANONICAL_FIELDS.effectiveDate,
        }),
      }]),
      /must reuse the descriptor's own schema/,
    );
  });

  it("registers the production intake projections over the canonical registry's own fields", () => {
    const registered = Object.entries(INTAKE_PROJECTIONS);
    assert.equal(registered.length > 0, true, "no workflow declares an intake projection");
    for (const [workflowId, projection] of registered) {
      assert.equal(
        DESCRIPTORS.some((descriptor) => String(descriptor.id) === workflowId),
        true,
        `${workflowId} has an intake projection but no registered descriptor`,
      );
      assert.equal(projection.targets.length > 0, true, `${workflowId} declares an empty projection`);
      for (const target of projection.targets) {
        const field = CANONICAL_FIELDS[target.canonicalFieldId];
        assert.notEqual(field, undefined, `${workflowId}.${target.targetFieldId} names no canonical field`);
        assert.equal(
          field.label,
          target.label,
          `${workflowId}.${target.targetFieldId} labels itself differently from its canonical field`,
        );
      }
    }
  });

  it("rejects a descriptor whose detail path is not in the producing node's output", () => {
    const spec = detailFixture();
    assert.throws(() => defineWorkflowDescriptor({
      ...spec,
      details: [{
        key: "missing",
        label: "Missing",
        source: { nodeId: "probe", fieldPath: "notAField" },
        display: "text",
      }],
    }), /unknown schema field notAField/);
    assert.throws(() => defineWorkflowDescriptor({
      ...spec,
      details: [
        { key: "dup", label: "One", source: { nodeId: "probe", fieldPath: "present" }, display: "badge" },
        { key: "dup", label: "Two", source: { nodeId: "probe", fieldPath: "eid" }, display: "eid" },
      ],
    }), /detail keys must be unique/);
    assert.deepEqual(
      workflowProjections(defineWorkflowDescriptor({ ...spec, details: [] })).steps.map((step) => step.key),
      ["probe"],
    );
  });

  it("keeps completion program reveal out of every workflow module", () => {
    for (const source of collectSourceClosure(REPO_ROOT, join(REPO_ROOT, "src/workflows/person-lookup/workflow.ts"))) {
      if (!source.path.startsWith("src/workflows/")) continue;
      const content = readFileSync(join(REPO_ROOT, source.path), "utf8");
      assert.equal(
        content.includes("revealCompletionProgram"),
        false,
        `${source.path} must not unseal another workflow's completion program`,
      );
    }
  });
});
