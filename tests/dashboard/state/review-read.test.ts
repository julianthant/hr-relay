import assert from "node:assert/strict";
import { it } from "vitest";
import type { DashboardClient } from "../../../src/dashboard/client/index.js";
import { readRunReview, rememberReview, rememberedReview } from "../../../src/dashboard/state/review-read.js";
import { SOURCE_RUN_ID } from "../../support/fixtures/ocr/source-pages.js";
import { ocrReviewPageFixture } from "../../support/fixtures/dashboard/ocr-review.js";
import { detail, selection } from "../../support/helpers/dashboard/ocr-review-editor-world.js";

it("starts the run detail and the review read together", async () => {
  const started: string[] = [];
  const selected = selection();
  const client = {
    runDetail: async () => { started.push("detail"); await Promise.resolve(); return detail(selected); },
    runSection: async () => { started.push("section"); return { section: "review" as const, payload: ocrReviewPageFixture(SOURCE_RUN_ID) }; },
  };
  const read = readRunReview(client as never, selected, new AbortController().signal);
  assert.deepEqual(started, ["detail", "section"]);
  assert.equal((await read).runId, SOURCE_RUN_ID);
});

it("remembers the last review per client, run and row revision", () => {
  const client = {} as DashboardClient, other = {} as DashboardClient;
  const page = ocrReviewPageFixture(SOURCE_RUN_ID);
  rememberReview(client, selection(1), page);
  assert.equal(rememberedReview(client, selection(1)), page);
  assert.equal(rememberedReview(client, selection(2)), undefined);
  assert.equal(rememberedReview(other, selection(1)), undefined);
});
