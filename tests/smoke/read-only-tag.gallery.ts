import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

test("the sample tag has one size on the Queue and on Explorer", async ({ mount, page }) => {
  const badge = page.getByText("Read-only", { exact: true });
  for (const story of ["read-only", "read-only-explorer"]) {
    await mount(`shell/header/${story}`);
    await expect(badge).toHaveCSS("font-size", "10px");
    await expect(badge).toHaveCSS("font-weight", "500");
  }
});
