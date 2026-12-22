import { DASHBOARD_CATALOG_MODULES, READABLE_WORKFLOW_MODULES } from "../../../../../src/backend/app/registries/workflow-registry.js";
import type { ArtifactRef } from "../../../../../src/models/artifacts/artifacts.js";
import type { OcrReviewRecord } from "../../../../../src/models/ocr/review-record.js";
import { type RegisteredTaskStore } from "../../../../../src/workflow-kit/task-registry.js";
import type { TestClock } from "../../../../../src/rules/time/clock.js";
import type { BrowserDriver } from "../../../../../src/workflow-kit/task.js";

export interface RecordedWrite {
  readonly runId: string;
  readonly nodeId: string;
  readonly eid: string;
}

export interface ScriptWorld {
  readonly clock: TestClock;

  hold(): Promise<void>;

  readonly run: () => Readonly<{ runId: string; subject: string; heldNode: () => string; loseAnswer: () => boolean }>;
  record(write: RecordedWrite): void;

  uploadPdf(bytes: Uint8Array): Promise<ArtifactRef>;

  putImage(bytes: Uint8Array): Promise<ArtifactRef>;
}

export interface ScriptedWorkflow {
  readonly module: (typeof DASHBOARD_CATALOG_MODULES)[number];

  submission(subject: string): Record<string, unknown>;

  readonly children?: readonly Readonly<{ descriptor: (typeof DASHBOARD_CATALOG_MODULES)[number]["descriptor"] }>[];

  stores?(world: ScriptWorld): readonly RegisteredTaskStore[];

  assertedEid?(answers: Readonly<Record<string, unknown>>): string | undefined;
  readonly contactAddress?: OcrReviewRecord["contactAddress"];

  prepare?(world: ScriptWorld, subject: string): Promise<Record<string, unknown>>;

  subjectOf(input: unknown, workflowId?: string): string;

  readonly writeNode?: string;
  drivers(world: ScriptWorld): Readonly<Record<string, (openIndex: number) => BrowserDriver>>;
}

export function catalogModule(id: string): (typeof DASHBOARD_CATALOG_MODULES)[number] {
  const found = DASHBOARD_CATALOG_MODULES.find(module => module.descriptor.id === id);
  if (found === undefined) throw new Error(`the dashboard catalog serves no ${id} workflow`);
  return found;
}

export const childModule = (id: string) => {
  const found = READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id);
  if (found === undefined) throw new Error(`the product registers no ${id} workflow`);
  return found;
};
