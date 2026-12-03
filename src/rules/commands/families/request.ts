import { z } from "zod";
import { ApplicationCommandRequestSchema } from "./application.js";
import { AssistantModelPreferenceCommandRequestSchema } from "./assistant-model-preference.js";
import { FailureResolutionCommandSchema } from "./failure-resolution.js";
import { GateCommandRequestSchema } from "./gate.js";
import { IntakeCommandRequestSchema } from "./intake.js";
import { NotificationCommandRequestSchema } from "./notification.js";
import { OcrReviewCommandRequestSchema } from "./ocr-review.js";
import { RunCommandRequestSchema } from "./run.js";
import { MarkedProtectedSettingsCommandRequestSchema, ProtectedSettingsCommandRequestSchema, SettingsCommandRequestSchema } from "./settings.js";
import { StartCommandRequestSchema } from "./start.js";
import { WorkerBrowserCommandRequestSchema } from "./worker.js";
import { WorkflowBatchCommandRequestSchema } from "./workflow-batch.js";

export const CommandRequestSchema = z.union([
  OcrReviewCommandRequestSchema,
  ApplicationCommandRequestSchema,
  AssistantModelPreferenceCommandRequestSchema,
  FailureResolutionCommandSchema,
  WorkflowBatchCommandRequestSchema,
  StartCommandRequestSchema,
  IntakeCommandRequestSchema,
  WorkerBrowserCommandRequestSchema,
  SettingsCommandRequestSchema,
  ProtectedSettingsCommandRequestSchema,
  MarkedProtectedSettingsCommandRequestSchema,
  RunCommandRequestSchema,
  GateCommandRequestSchema,
  NotificationCommandRequestSchema,
]);
