
import assert from "node:assert/strict";
import { describe,it } from "vitest";
import {
classifyNameSimilarity,
scoreNameMatch,
matchesExactPersonName,
} from "../../../src/rules/matching/name-match.js";

describe("exact person names", () => {
  it("accepts case, whitespace and Last, First display order without accepting prefixes or missing names", () => {
    assert.equal(matchesExactPersonName("Petra Mira Quillan", "QUILLAN, Petra   Mira"), true);
    assert.equal(matchesExactPersonName("Quillan, Petra M.", "Petra M Quillan"), true);
    assert.equal(matchesExactPersonName("Petra M. Quillan", "Quillan, Petra M"), true);
    for (const observed of ["Directoryfixture, Mismatchcase", "Quillan, Petra", "Quillan, Mira", "Quillan, Petra Mirabel", "Petra, Quillan"]) {
      assert.equal(matchesExactPersonName(observed, "Quillan, Petra Mira"), false);
    }
  });

  it("accepts canonically equivalent spellings in display order", () => {
    assert.equal(matchesExactPersonName("MIRÁ 林", "林, Mira\u0301"), true);
  });
});

describe("Unicode name tokens", () => {
  it("treats canonically equivalent letters as exact tokens", () => {
    assert.deepEqual(scoreNameMatch("MIRÁ 林", "林, Mira\u0301"), { score: 1, reason: "exact" });
    assert.equal(classifyNameSimilarity("MIRÁ 林", "林, Mira\u0301"), "same");
  });

  it("keeps distinct non-Latin surnames in mixed-script names", () => {
    assert.deepEqual(scoreNameMatch("Mira 林", "Mira 森"), { score: 0.7, reason: "fuzzy" });
    assert.equal(classifyNameSimilarity("Mira 林", "Mira 森"), "similar");
  });

  it("keeps combining marks that distinguish name spellings", () => {
    assert.deepEqual(scoreNameMatch("Mira नीला", "Mira नाला"), { score: 0.7, reason: "fuzzy" });
    assert.equal(classifyNameSimilarity("Mira नीला", "Mira नाला"), "similar");
  });
});

describe("scoreNameMatch — the ported five-tier scorer", () => {
  it("scores identical token sets 1.0 regardless of order and punctuation", () => {
    assert.deepEqual(scoreNameMatch("Morrow, Bea", "Bea Morrow"), { score: 1.0, reason: "exact" });
  });

  it("scores an extra middle name as a 0.9 token-set match", () => {
    assert.deepEqual(scoreNameMatch("John Michael Doe", "John Doe"), { score: 0.9, reason: "token-set" });
  });

  it("keeps the 2-distinct-token guard: 'John John' must not token-set match 'John X'", () => {
    const result = scoreNameMatch("John John", "John Xavier");
    assert.notEqual(result.reason, "token-set");
  });

  it("scores a small typo 0.7 through the fuzzy tier", () => {
    assert.deepEqual(scoreNameMatch("John Doee", "John Doe"), { score: 0.7, reason: "fuzzy" });
  });

  it("scores unrelated names 0", () => {
    assert.deepEqual(scoreNameMatch("Zebulon Highwater", "Bea Morrow"), { score: 0, reason: "none" });
  });

  it("scores an empty side 0", () => {
    assert.deepEqual(scoreNameMatch("", "Bea Morrow"), { score: 0, reason: "none" });
  });
});

describe("classifyNameSimilarity — the ported same/similar/different classifier", () => {
  it("calls a token-order swap the same person", () => {
    assert.equal(classifyNameSimilarity("Balmaceda, Jaden", "Jaden Balmaceda"), "same");
  });

  it("tolerates an extra middle name on the longer side as same", () => {
    assert.equal(classifyNameSimilarity("John Doe", "John Michael Doe"), "same");
  });

  it("calls the live Jaden/Jayden spelling drift similar, not different", () => {
    assert.equal(classifyNameSimilarity("Balmaceda, Jaden", "Jayden Balmaceda"), "similar");
  });

  it("calls a token with no within-2-edit partner different", () => {
    assert.equal(classifyNameSimilarity("Rick Roe", "Casefixture Sampleworker"), "different");
  });

  it("requires a separate match for each occurrence of a repeated token", () => {
    assert.equal(classifyNameSimilarity("Lee Lee", "Lee Thompson"), "different");
    assert.equal(classifyNameSimilarity("Lee Thompson", "Lee Lee"), "different");
    assert.equal(classifyNameSimilarity("Lee Lee", "Lee Michael Lee"), "same");
  });

  it("pairs spelling variants one-to-one even when they compete for an exact token", () => {
    assert.equal(classifyNameSimilarity("Sam Tam", "Sam Saul"), "similar");
    assert.equal(classifyNameSimilarity("Sam Saul", "Sam Tam"), "similar");
    assert.equal(classifyNameSimilarity("Lee Lea", "Lee Thompson"), "different");
  });

  it("calls an empty side different", () => {
    assert.equal(classifyNameSimilarity("", "Bea Morrow"), "different");
  });
});
