import { IntakeCommandResultWireSchema } from "../../../../../src/models/dashboard/workbooks.js";
import { OcrCommandResultWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { WorkerCommandResultWireSchema } from "../../../../../src/models/dashboard/worker-command-result.js";
import { ResumeCommandResultWireSchema } from "../../../../../src/models/dashboard/resume-command-result.js";
import { StartCommandResultWireSchema } from "../../../../../src/models/dashboard/start-command-result.js";
import type { RedactionSurface, SurfaceLeafOrigin } from "./surface-contract.js";

export const commandResultCatalog: {
  readonly surfaces: readonly RedactionSurface[];
  readonly origins: {
    readonly ocr: readonly SurfaceLeafOrigin[];
    readonly intakeAndWorker: readonly SurfaceLeafOrigin[];
  };
} = {
  surfaces: [
    { id: "wire/intake-command-result", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: IntakeCommandResultWireSchema },
    { id: "wire/ocr-command-result", egress: "operator-loopback", module: "src/models/dashboard/run-detail.ts", schema: OcrCommandResultWireSchema },
    { id: "wire/worker-command-result", egress: "operator-loopback", module: "src/models/dashboard/worker-command-result.ts", schema: WorkerCommandResultWireSchema },
    { id: "wire/resume-command-result", egress: "operator-loopback", module: "src/models/dashboard/resume-command-result.ts", schema: ResumeCommandResultWireSchema },
    { id: "wire/start-command-result", egress: "operator-loopback", module: "src/models/dashboard/start-command-result.ts", schema: StartCommandResultWireSchema },
  ],
  origins: {
    ocr: [
      ...["address1", "address2", "city", "state", "postalCode", "country"].map(field => ({
        surface: "wire/ocr-command-result",
        path: `request.payload.contactAddress.fields.${field}`,
        origin: "captured-hr-value" as const,
      })),
      { surface: "wire/ocr-command-result", path: "request.payload.fields.answers[].raw", origin: "captured-hr-value" },
      { surface: "wire/ocr-command-result", path: "request.payload.fields.answers[].reason", origin: "captured-hr-value" },
      { surface: "wire/ocr-command-result", path: "request.payload.fields.answers[].value", origin: "captured-hr-value" },
      { surface: "wire/ocr-command-result", path: "request.payload.ocrApproval.selectedRecordIds[]", origin: "repository-authored" },
      { surface: "wire/ocr-command-result", path: "request.payload.result.value", origin: "captured-hr-value" },
      { surface: "wire/ocr-command-result", path: "request.reason", origin: "operator-authored" },
      { surface: "wire/ocr-command-result", path: "result.entries", origin: "protected-value" },
      { surface: "wire/ocr-command-result", path: "result.message", origin: "captured-hr-value" },
      { surface: "wire/ocr-command-result", path: "result.workerStartup.message", origin: "repository-authored" },
      { surface: "wire/ocr-command-result", path: "result.workerStartup.detail", origin: "external-text" },
    ],
    intakeAndWorker: [
      { surface: "wire/intake-command-result", path: "request.payload.correctedValue", origin: "captured-hr-value" },
      { surface: "wire/intake-command-result", path: "request.payload.reason", origin: "operator-authored" },
      { surface: "wire/intake-command-result", path: "request.payload.sheet", origin: "captured-hr-value" },
      { surface: "wire/intake-command-result", path: "request.reason", origin: "operator-authored" },
      { surface: "wire/intake-command-result", path: "result.entries", origin: "protected-value" },
      { surface: "wire/intake-command-result", path: "result.message", origin: "captured-hr-value" },
      { surface: "wire/intake-command-result", path: "result.workerStartup.message", origin: "repository-authored" },
      { surface: "wire/intake-command-result", path: "result.workerStartup.detail", origin: "external-text" },
      { surface: "wire/worker-command-result", path: "request.reason", origin: "operator-authored" },
      { surface: "wire/worker-command-result", path: "result.entries", origin: "protected-value" },
      { surface: "wire/worker-command-result", path: "result.message", origin: "captured-hr-value" },
      { surface: "wire/worker-command-result", path: "result.workerStartup.message", origin: "repository-authored" },
      { surface: "wire/worker-command-result", path: "result.workerStartup.detail", origin: "external-text" },
      { surface: "wire/start-command-result", path: "request.reason", origin: "operator-authored" },
      { surface: "wire/start-command-result", path: "result.entries", origin: "protected-value" },
      { surface: "wire/start-command-result", path: "result.message", origin: "captured-hr-value" },
      { surface: "wire/start-command-result", path: "result.workerStartup.message", origin: "repository-authored" },
      { surface: "wire/start-command-result", path: "result.workerStartup.detail", origin: "external-text" },
    ],
  },
};
