import { expect } from "@playwright/test";
import { FIXTURE_DAY } from "./fixture-identity.js";
import { FIXTURE_INTAKE_IDS } from "../../../fixtures/dashboard/fixture-intake.js";
import type { ReferenceScene,SceneAnchors } from "./reference-scenes.js";
export const SCENES: readonly ReferenceScene[] = [

  { id: "intake-mapping", route: { day: FIXTURE_DAY, intake: FIXTURE_INTAKE_IDS.mapping } },

  { id: "intake-review", route: { day: FIXTURE_DAY, intake: FIXTURE_INTAKE_IDS.validated } },

  { id: "intake-manifest", route: { day: FIXTURE_DAY, intake: FIXTURE_INTAKE_IDS.manifest } },

  { id: "intake-rerun", route: { day: FIXTURE_DAY, intake: FIXTURE_INTAKE_IDS.rerun } }];
export const ANCHORS: SceneAnchors = {
  "intake-rerun": async (page) => {
    await page.getByRole("button", { name: "3 Start", exact: true }).click();
    await expect(page.getByRole("list", { name: "Intake steps" }).locator('[aria-current="step"]')).toHaveText("3Start");
    await expect(page.getByRole("heading", { name: /^Earlier import, / })).toBeVisible();
    await expect(page.getByRole("table", { name: "Rows that differ from the earlier import" })).toBeVisible();
  }};
