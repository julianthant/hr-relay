import { expect, it } from "vitest";
import { sheetsStoryServer } from "./spreadsheets-story-fixtures.js";

it("seeds workbooks only on first request and keeps edits within one story", async () => {
  let seeds = 0;
  const options = {
    get seed() {
      seeds += 1;
      return "few" as const;
    },
  };
  const first = sheetsStoryServer(options);
  const next = sheetsStoryServer(options);
  expect(seeds).toBe(0);

  await Promise.all([first.client.workbookCatalog(), first.client.workbookCompatibility()]);
  expect(seeds).toBe(1);
  const original = await first.client.workbookOpen("plain");
  expect(original.workbook.sheets[0].rows[1].cells[0].value).toBe("10000002");
  const edited = structuredClone(original.workbook);
  edited.sheets[0].rows[1].cells[0].value = "10000003";
  await first.client.workbookSave("plain", original.version, edited);
  expect((await first.client.workbookOpen("plain")).workbook).toEqual(edited);
  expect(seeds).toBe(1);

  expect(await next.client.workbookOpen("plain")).toEqual(original);
  expect(seeds).toBe(2);
});
