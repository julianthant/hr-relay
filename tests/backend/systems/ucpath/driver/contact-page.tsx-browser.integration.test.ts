import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

it.each([
  ["persisted contact rows", "readEmergencyContacts"],
  ["additional phone numbers", "readContactsWithOtherPhones"],
] as const)("reads %s in Chromium through the development loader", (_label, method) => {
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { chromium } from "playwright";
    import { createUcpathPersonOrgDriver } from "./src/backend/systems/ucpath/driver/interpreter.ts";
    import { UCPATH_WORKFORCE_JOB_SUMMARY_UI } from "./src/backend/systems/ucpath/driver/workforce-job-summary-ui-registry.ts";
    import { UcpathEmergencyContactInputSchema } from "./src/models/systems/ucpath/emergency-contacts.ts";
    import { manualClock } from "./src/rules/time/clock.ts";

    const root = "tests/support/fixtures/ui/ucpath/emergency-contact";
    const fixture = JSON.parse(readFileSync(root + ".fixture.json", "utf8"));
    const phone = { type: "Mobile", number: "202-555-0101", extension: null };
    const body = readFileSync(root + ".html", "utf8")
      .replace("__FIXTURE__", JSON.stringify({ ...fixture, otherPhones: [[phone]] }));
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.route("**/*", route => route.fulfill({ contentType: "text/html", body }));
      await page.goto(new URL("/", UCPATH_WORKFORCE_JOB_SUMMARY_UI.url).href);
      const clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
      const driver = createUcpathPersonOrgDriver(() => undefined, page, clock);
      const method = ${JSON.stringify(method)};
      const read = await driver[method](UcpathEmergencyContactInputSchema.parse(fixture.input));
      const contacts = read.rows.filter(row => row.kind === "contact");
      assert.deepEqual(contacts.map(row => row.effect.name), ["Taylor Sample"]);
      if (method === "readContactsWithOtherPhones") assert.deepEqual(contacts[0].effect.otherPhones, [phone]);
      assert.equal(await page.evaluate(() => window.contactFixtureState.saves), 0);
    } finally {
      await browser.close();
    }
  `], { cwd: fileURLToPath(new URL("../../../../..", import.meta.url)) });
});
