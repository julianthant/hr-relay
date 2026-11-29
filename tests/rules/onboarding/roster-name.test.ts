import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { RosterNameUnresolvedError, rosterHireNames, splitRosterName } from "../../../src/rules/onboarding/roster-name.js";

const crm = (firstName: string, middleName: string, lastName: string) => ({ firstName, middleName, lastName });
const name = (firstName: string, middleName: string, lastName: string) => ({ firstName, middleName, lastName });
const legalOf = (legalName: string, fields: ReturnType<typeof crm>) => rosterHireNames({ legalName, livedName: null }, fields).legal;

describe("roster name split against CRM anchors", () => {
  it.each([
    ["Legalfixture Rosterfixture", crm("Jon", "", "Rosterfixture"), name("Legalfixture", "", "Rosterfixture")],
    ["Rosterfixture, Legalfixture", crm("Jon", "", "Smyth"), name("Legalfixture", "", "Rosterfixture")],
    ["Legalfixture Middlefixture Rosterfixture", crm("Legalfixture", "", "Rosterfixture"), name("Legalfixture", "Middlefixture", "Rosterfixture")],
    ["Legalfixture Middlefixture Rosterfixture", crm("Jon", "M", "Rosterfixture"), name("Legalfixture", "Middlefixture", "Rosterfixture")],
    ["Mary Ann Rosterfixture", crm("Mary Ann", "", "Rosterfixture"), name("Mary Ann", "", "Rosterfixture")],
    ["Maria Lopez Garcia", crm("Maria", "", "Lopez Garcia"), name("Maria", "", "Lopez Garcia")],
  ])("splits %s", (cell, fields, expected) => {
    assert.deepEqual(legalOf(cell, fields), expected);
  });

  it.each([
    ["Legalfixture Middlefixture Rosterfixture", crm("Jon", "", "Rosterfixture")],
    ["Legalfixture Rosterfixture", crm("Jon", "", "Jones")],
    ["Mary Ann Rosterfixture", crm("Mary Ann", "Ann", "Rosterfixture")],
  ])("refuses %s when the CRM record cannot prove the split", (cell, fields) => {
    assert.throws(() => legalOf(cell, fields), RosterNameUnresolvedError);
  });

  it("derives the preferred name from the lived cell", () => {
    const fields = crm("Jon", "", "Rosterfixture");
    const legalName = "Legalfixture Middlefixture Rosterfixture";
    const legal = name("Legalfixture", "Middlefixture", "Rosterfixture");
    const anchored = { ...fields, middleName: "M" };
    assert.deepEqual(rosterHireNames({ legalName, livedName: null }, anchored), { legal, preferred: legal });
    assert.deepEqual(rosterHireNames({ legalName, livedName: "legalfixture  middlefixture ROSTERFIXTURE" }, anchored), { legal, preferred: legal });
    assert.deepEqual(rosterHireNames({ legalName, livedName: "Jon" }, anchored).preferred, name("Jon", "", "Rosterfixture"));
    assert.deepEqual(rosterHireNames({ legalName, livedName: "Jon Rosterfixture" }, anchored).preferred, name("Jon", "", "Rosterfixture"));
    assert.throws(() => rosterHireNames({ legalName, livedName: "Alex" }, anchored), RosterNameUnresolvedError);
  });

  it("refuses two commas and an empty comma side", () => {
    const anchors = { last: ["Rosterfixture"], first: ["Jon"], middle: [""] };
    for (const cell of ["Rosterfixture, Jon, Jr", "Rosterfixture,", ", Jon", "Rosterfixture , "]) assert.throws(() => splitRosterName(cell, anchors), RosterNameUnresolvedError);
  });

  it("matches accents, case and punctuation but keeps the roster's own words", () => {
    assert.deepEqual(splitRosterName("José  María O'Neil", { last: ["oneil"], first: ["JOSE"], middle: [""] }),
      name("José", "María", "O'Neil"));
    assert.deepEqual(splitRosterName("garcía, josé", { last: ["Garcia"], first: ["Jose"], middle: [""] }), name("josé", "", "garcía"));
  });

  it("requires a last-name anchor to leave a given name and ignores empty anchors", () => {
    assert.throws(() => splitRosterName("Rosterfixture", { last: ["Rosterfixture"], first: [""], middle: [""] }), RosterNameUnresolvedError);
    assert.throws(() => splitRosterName("Jon Rosterfixture", { last: [""], first: ["Jon"], middle: [""] }), RosterNameUnresolvedError);
    assert.deepEqual(splitRosterName("Ann Lee Rosterfixture", { last: ["Lee Rosterfixture", "Rosterfixture"], first: [""], middle: [""] }), name("Ann", "", "Lee Rosterfixture"));
  });
});
