import assert from "node:assert/strict";
import { it } from "vitest";
import { notificationDescriptors } from "../../../../../src/backend/app/composition/dashboard/notification-wiring.js";
import { SERVER_REGISTRY } from "../../../../../src/backend/app/registries/workflow-registry.js";

it("names a child-only workflow's notification by its own label", () => {
  assert.equal(SERVER_REGISTRY["ocr"], undefined);
  assert.equal(notificationDescriptors.resolve("ocr")?.label, "OCR");
  assert.equal(notificationDescriptors.resolve("emergency-contact")?.label, SERVER_REGISTRY["emergency-contact"]?.descriptor.label);
  assert.equal(notificationDescriptors.resolve("no-such-workflow"), undefined);
});
