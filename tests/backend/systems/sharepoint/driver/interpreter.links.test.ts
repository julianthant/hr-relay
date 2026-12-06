import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { parseSharePointWorkbookLink } from "../../../../../src/backend/systems/sharepoint/driver/interpreter.js";
import { createSystemSessionTestWorld } from "../../../../support/helpers/backend/system-session-world.js";

const { CONFIG } = createSystemSessionTestWorld();
const ORIGIN = CONFIG.urls.sharepoint.prod.entry;
const SITE = `${ORIGIN}/sites/Personnel`;
const LINK = `${SITE}/Shared%20Documents/Book.xlsx`;

describe("canonical SharePoint workbook links", () => {
  it("decodes ResourcePath once, preserving percent, hash, apostrophes and site case", () => {
    const target = parseSharePointWorkbookLink(`${SITE}/Shared%20Documents/100%25%23O'Brien.xlsx`, ORIGIN);
    assert.equal(target.siteUrl, SITE);
    assert.equal(target.serverRelativePath, "/sites/Personnel/Shared Documents/100%#O'Brien.xlsx");
    assert.equal(new URL(target.metadataUrl).searchParams.get("@path"), "'/sites/Personnel/Shared Documents/100%#O''Brien.xlsx'");
    assert.equal(Object.isFrozen(target), true);
    assert.equal(parseSharePointWorkbookLink(`${ORIGIN}/Library/Book.csv`, ORIGIN).siteUrl, ORIGIN);
    assert.equal(parseSharePointWorkbookLink(`${ORIGIN}/teams/Team/Library/Book.xlsx`, ORIGIN).siteUrl, `${ORIGIN}/teams/Team`);
    assert.equal(parseSharePointWorkbookLink(LINK, SITE).siteUrl, SITE);
  });

  it.each([
    "https://relay-audit-fixture-five-1.sharepoint.com/Book.xlsx", "http://ucsdcloud.sharepoint.com/Book.xlsx", `${ORIGIN}:443/Book.xlsx`,
    "https://user:secret@ucsdcloud.sharepoint.com/Book.xlsx", `${LINK}?web=1`, `${LINK}#sheet`,
    `${ORIGIN}/:x:/s/Team/Book.xlsx`, `${ORIGIN}/_layouts/15/Doc.aspx`, `${ORIGIN}/guestaccess/Book.xlsx`,
    `${SITE}/../Library/Book.xlsx`, `${SITE}/%2e%2e/Book.xlsx`, `${SITE}/Library%2fBook.xlsx`, `${SITE}/Bad%zz.xlsx`,
    `${SITE}/Null%00.xlsx`, `${SITE}/Control%1f.xlsx`, `${SITE}/Delete%7f.xlsx`, `${SITE}/Back%5cslash.xlsx`,
  ])("refuses unsupported URL before browser or secret access: %s", link => {
    assert.throws(() => parseSharePointWorkbookLink(link, ORIGIN), { code: "SHAREPOINT_LINK_UNSUPPORTED" });
  });
});
