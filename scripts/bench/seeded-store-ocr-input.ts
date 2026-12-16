import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registryForTaskStores } from "../../src/backend/app/registries/task-store-loaders.js";
import { taskStoreRegistry } from "../../src/backend/app/registries/task-registry.js";
import { createOcrSourceService } from "../../src/backend/runs/commands/ocr-source-service.js";
import type { RunRecordService } from "../../src/backend/runs/lifecycle/run-record-service.js";
import { createContentAddressedArtifactWriter } from "../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import type { ProfileRuntimeStorage } from "../../src/backend/profiles/profile-runtime.js";
import { ocrForm } from "../../src/models/ocr/form-registry.js";
import { ExtractPdfPages, type ExtractPdfPagesOutputSchema } from "../../src/models/processing/extraction/extract-pdf-pages.js";
import { OcrInputSchema } from "../../src/models/workflows/ocr/input.js";
import { bindManualOcrPageReading } from "../../src/models/workflows/ocr/page-accounting.js";
import { buildOcrSourceManifest, ocrPageInputs, type OcrPageInput } from "../../src/models/workflows/ocr/source-manifest.js";
import { LOCAL_OPERATOR_ACTOR_ID as actorId } from "../../src/rules/identity/ids.js";
import { systemClock as clock } from "../../src/rules/time/clock.js";
import { defineTask } from "../../src/workflow-kit/task.js";
import { defineServiceStore } from "../../src/workflow-kit/task-registry.js";
import type { z } from "zod";

function pageReading(page: OcrPageInput) {
  const answers = Object.fromEntries(ocrForm("emergency-contact").fields.map(({ path }) => {
    const raw = path === "contact.name" ? "Example, Robin" : path === "contact.relationship" ? "Spouse" : undefined;
    return [path, raw === undefined ? { state: "absent", reason: "blank" } : { state: "read", raw, confidence: 0.9 }];
  }));
  return bindManualOcrPageReading(page, actorId, { formType: page.formType, sourcePage: page.sourcePage,
    sourceSha256: page.image.sha256, readAt: clock.now().toISOString(), source: { kind: "operator", actorId }, pageKind: "emergency-contact", record: { answers } });
}

function scriptedRenderer(output: z.output<typeof ExtractPdfPagesOutputSchema>) {
  const render = defineTask(ExtractPdfPages, { sessions: [], async run({ ctx }) {
    ctx.recordData([{ direction: "read", field: "pageCount", value: output.pageCount }, { direction: "read", field: "pages", value: output.pages }]);
    return output;
  } });
  return registryForTaskStores([...taskStoreRegistry.stores.filter(store => store.namespace !== "extraction"),
    defineServiceStore("extraction", { render })]);
}

export async function seededOcrInput({ admission, database, assertCurrent }: ReturnType<ProfileRuntimeStorage["selectedContext"]>, reader: RunRecordService) {
  const artifacts = createContentAddressedArtifactWriter({ admission });
  const artifactReader = createServerVerifiedArtifactReader({ admission });
  await Promise.all([artifacts.ready, artifactReader.ready]);
  const sources = createOcrSourceService({ database, reader, clock, artifacts, artifactReader, assertCurrent });
  const { artifact: document } = await sources.upload({ actorId, fileName: "checkpoint.pdf", mediaType: "application/pdf",
    bytes: new TextEncoder().encode("%PDF-1.7\nSynthetic checkpoint page\n%%EOF") });
  const image = await artifacts.put(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGvwAAAAASUVORK5CYII=", "base64"), { mediaType: "image/png" });
  const rendered = { pageCount: 1, pages: [{ sourcePage: 1, image }] };
  const [page] = ocrPageInputs(buildOcrSourceManifest(document, rendered), randomUUID(), "emergency-contact");
  assert.ok(page);
  const submission = OcrInputSchema.parse({ document, readingId: page.readingId, formType: page.formType, roster: null,
    approval: "review-only", reading: { kind: "manual", actorId, assertions: [{ sourcePage: 1, extraction: pageReading(page).extraction }] } });
  return { submission, stores: scriptedRenderer(rendered), artifacts };
}
