import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { descriptorRuntimeNodes, workflowDryRunSupport } from "../../../workflow-kit/workflow.js";
import type { Clock } from "../../../rules/time/clock.js";
import { PACIFIC_TIME_ZONE } from "../../../models/dashboard/search-calendar.js";
import { PreflightReportSchema } from "../../../models/preflight/preflight.js";
import { z } from "zod";
import { FrontendBootstrapWireSchema, type FrontendBootstrapWire, type WorkflowStartWire, type WorkflowStartReadiness } from "../../../models/dashboard/bootstrap.js";
import { BrowserSystemIdSchema, LOCAL_OPERATOR_ACTOR_ID, WorkflowIdSchema, type Fingerprint } from "../../../rules/identity/ids.js";
import type { WorkflowModuleRole } from "../../../workflow-kit/validation/module-role.js";
import { projectStartRows, projectStartSteps, startRowWire, startStepWireControl } from "../start/step-selection.js";
import type { RunQueueProjection } from "../projections/run-queue-projection.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH } from "../../../models/config/protected-settings.js";
import { projectWorkbookCompatibilityFromRepository, type WorkbookReferenceWorkflow } from "../../workbooks/workbook-library-service.js";

import { WorkbookCompatibilitySchema, type WorkbookCompatibility } from "../../../models/dashboard/workbook-library.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { AuthorityMetaSchema } from "../../storage/sqlite/authority-connection.js";
import { defineLaneRead, type DashboardReadLanes } from "../../storage/sqlite/dashboard-read-host.js";

interface BootstrapModuleView {
  readonly descriptor: AnyWorkflowDescriptor;
  readonly role: WorkflowModuleRole;

  readonly intake?: unknown;
}

export interface BootstrapQueryDeps {
  readonly appVersion: string;
  readonly actorLabel: () => string;
  readonly clock: Clock;
  /** The composition root's own tuple — never a re-listed copy of it. */
  readonly modules: readonly BootstrapModuleView[];
  readonly descriptorSetHash: Fingerprint;
  readonly settingsSchemaHash: Fingerprint;
  readonly projection: Pick<RunQueueProjection, "generation">;
  /** Probes the authority store, on a read lane when one is composed; throws or rejects when it cannot be reached. */
  readonly authorityMeta: () => AuthorityMetaProbe | Promise<AuthorityMetaProbe>;
  readonly workbookCompatibility: (workflows: readonly WorkbookReferenceWorkflow[]) => WorkbookCompatibility | Promise<WorkbookCompatibility>;
  /** The one retained report produced by the composed preflight authority. */
  readonly preflightReport: () => z.infer<typeof PreflightReportSchema>;
}

type AuthorityMetaProbe = Readonly<{ schemaVersion: number; authorityGeneration: number }>;

const authorityMetaLaneRead = defineLaneRead(import.meta.url, "authority-meta", {
  lane: "navigation", priority: "interactive", args: z.strictObject({}),
  run: ({ native }) => native.getMeta(),
});

export const laneAuthorityMeta = (lanes: Pick<DashboardReadLanes, "read">) => async (): Promise<AuthorityMetaProbe> =>
  AuthorityMetaSchema.parse(JSON.parse((await lanes.read(authorityMetaLaneRead, {})).body));

const WORKBOOK_COMPATIBILITY_TABLES = ["workbook_library", "workbook_library_state", "workbook_payloads", "workbook_types", "workflow_workbook_selections"] as const;
const WorkbookCompatibilityArgsSchema = z.strictObject({
  workflows: z.array(z.strictObject({
    id: z.string(), label: z.string(), requiredWorkbookFields: z.array(z.string()),
    workbookReference: z.strictObject({ id: z.string(), keyFieldId: z.string(), mode: z.enum(["keys", "all"]), writableFields: z.array(z.string()) }).optional(),
  })),
});

const workbookCompatibilityLaneRead = defineLaneRead(import.meta.url, "workbook-compatibility", {
  lane: "navigation", priority: "interactive", tables: WORKBOOK_COMPATIBILITY_TABLES, args: WorkbookCompatibilityArgsSchema,
  run: ({ native: { authority } }, { workflows }) => projectWorkbookCompatibilityFromRepository(authority.workbooks, workflows),
});

export const laneWorkbookCompatibility = (lanes: Pick<DashboardReadLanes, "read">) =>
  async (workflows: readonly WorkbookReferenceWorkflow[]): Promise<WorkbookCompatibility> =>
    WorkbookCompatibilitySchema.parse(JSON.parse((await lanes.read(workbookCompatibilityLaneRead, { workflows: workflows.map(workflow => ({
      id: workflow.id, label: workflow.label, requiredWorkbookFields: [...workflow.requiredWorkbookFields],
      ...(workflow.workbookReference === undefined ? {} : { workbookReference: { ...workflow.workbookReference, writableFields: [...workflow.workbookReference.writableFields] } }),
    })) })).body));

export function projectWorkflowStartSteps(descriptor: AnyWorkflowDescriptor): WorkflowStartWire["steps"] {
  const nodes = descriptorRuntimeNodes(descriptor);
  return projectStartSteps(descriptor).map(step => {
    const category = descriptor.timeline.find(entry => String(entry.key) === step.key);
    if (category === undefined) throw new Error("START_STEP_TIMELINE_UNAVAILABLE");
    const members = nodes.filter(node => category.nodes.some(member => member.id === node.id));
    return {
      key: step.key, label: step.label,
      systems: BrowserSystemIdSchema.options.filter(system => members.some(node => node.kind === "task"
        ? node.uses.id.startsWith(`${system}/`)
        : node.kind === "transaction" && (node.prepare.uses.id.startsWith(`${system}/`) || node.commit.uses.id.startsWith(`${system}/`)))),
      includedByDefault: step.includedByDefault, control: startStepWireControl(step.control),
    };
  });
}

export function projectWorkflowStartReadiness(workflow: WorkbookReferenceWorkflow, compatibility: WorkbookCompatibility): WorkflowStartReadiness {
  if (workflow.workbookReference === undefined) return { scope: "workbook-sources", state: "ready" };
  const workflowId = WorkflowIdSchema.parse(workflow.id);
  const projection = compatibility.workflows.find(candidate => candidate.workflowId === workflow.id);
  if (projection === undefined) throw new Error(`WORKBOOK_COMPATIBILITY_UNAVAILABLE: ${workflow.id}`);
  if (JSON.stringify(projection.requiredWorkbookFields) !== JSON.stringify(workflow.requiredWorkbookFields)
    || JSON.stringify(projection.workbookReference ?? null) !== JSON.stringify(workflow.workbookReference ?? null)) {
    throw new Error(`WORKBOOK_COMPATIBILITY_DECLARATION_MISMATCH: ${workflow.id}`);
  }
  if (projection.sources.length > 0) return { scope: "workbook-sources", state: "selection-needed",
    fixAction: { kind: "choose-workbook-sources", workflowId } };
  if (compatibility.libraries.length === 0) return { scope: "workbook-sources", state: "unavailable",
    reasonCode: "WORKBOOK_LIBRARY_EMPTY", reason: ERROR_CATALOG.WORKBOOK_LIBRARY_EMPTY.text,
    fixAction: { kind: "import-workbook", workflowId } };
  const coverages = compatibility.libraries.flatMap(library => library.sheets.flatMap(sheet =>
    sheet.workflows.filter(coverage => coverage.workflowId === workflow.id)));
  const reasonCode = coverages.some(coverage => coverage.reasonCode === "WORKBOOK_FIELDS_DUPLICATE")
    && coverages.every(coverage => coverage.reasonCode !== "WORKBOOK_FIELDS_MISSING")
      ? "WORKBOOK_FIELDS_DUPLICATE" as const : "WORKBOOK_FIELDS_MISSING" as const;
  return { scope: "workbook-sources", state: "unavailable", reasonCode, reason: ERROR_CATALOG[reasonCode].text,
    fixAction: { kind: "review-workbook-fields", workflowId,
      requiredFields: [...projection.requiredWorkbookFields] } };
}

export async function buildBootstrap(deps: BootstrapQueryDeps): Promise<FrontendBootstrapWire> {
  let storageAuthority: "healthy" | "unavailable" = "healthy";
  try {
    await deps.authorityMeta();
  } catch {
    // The wire enum is closed; the exact failure surfaces through the
    // authority routes themselves, which throw rather than degrade.
    storageAuthority = "unavailable";
  }
  const preflight = PreflightReportSchema.parse(deps.preflightReport());
  const workbookCompatibility = await deps.workbookCompatibility(deps.modules.map(module => module.descriptor));
  return FrontendBootstrapWireSchema.parse({
    wireVersion: 1,
    appVersion: deps.appVersion,
    descriptorHash: deps.descriptorSetHash,
    settingsSchemaHash: deps.settingsSchemaHash,
    protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH,
    projectionGeneration: deps.projection.generation(),
    actor: { id: LOCAL_OPERATOR_ACTOR_ID, label: deps.actorLabel() },
    serverClock: { now: deps.clock.now().toISOString(), zone: PACIFIC_TIME_ZONE },
    storage: {
      authority: storageAuthority,
    },
    preflight: preflight.results.map((result) => ({
      id: result.check,
      label: result.check,
      verdict: result.status,
      detail: result.status === "warning" ? `${result.summary} — ${result.impact}` : result.summary,
      blocks: result.status === "fail" ? result.blocks : [],
      ...(result.status === "pass" ? {} : { remediation: result.remediation }),
      checkedAt: preflight.checkedAt,
    })),

    workflows: deps.modules.map(({ descriptor, role, intake }) => ({
      id: descriptor.id,
      code: descriptor.code,
      label: descriptor.label,
      icon: descriptor.icon,
      categoryId: descriptor.category,
      descriptorFingerprint: descriptor.contractFingerprint,
      availability: { state: "available" },
      role,

      start: {
        readiness: projectWorkflowStartReadiness(descriptor, workbookCompatibility),
        ...(descriptor.summary === undefined ? {} : { summary: descriptor.summary }),
        enqueue: descriptor.enqueue,
        // The modal's Options and Confirm facts use the envelope's descriptor version.
        version: descriptor.version,
        steps: projectWorkflowStartSteps(descriptor),
        rows: projectStartRows(descriptor).map(startRowWire),
        ...(descriptor.surfaces.inputRun === undefined
          ? {}
          : { inputRun: descriptor.surfaces.inputRun }),
        ...(descriptor.surfaces.uploadRun === undefined ? {} : { uploadRun: { ...descriptor.surfaces.uploadRun, supportsDryRun: workflowDryRunSupport(descriptor).state === "supported" } }),

        spreadsheetIntake: intake !== undefined,
        requiredWorkbookFields: [...descriptor.requiredWorkbookFields],
        ...(descriptor.workbookReference === undefined ? {} : { workbookReference: descriptor.workbookReference }),
        ...(descriptor.workbookCheck === undefined ? {} : { workbookCheck: descriptor.workbookCheck }),
      },
    })),
  });
}
