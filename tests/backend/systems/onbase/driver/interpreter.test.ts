import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "vitest";
import { createOnbaseDriver } from "../../../../../src/backend/systems/onbase/driver/interpreter.js";
import { ONBASE_EXAMPLE_TARGET, OnbaseImportError, ONBASE_DISPLAYED_EID, OnbaseTargetSchema } from "../../../../../src/models/systems/onbase/import-document.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { fakeOnbasePage } from "../../../../support/helpers/browser/fake-onbase-page.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";

const pdf = (label: string) => Buffer.from(`%PDF-1.4\n${label}\nstartxref\n0\n%%EOF\n`);
const linearizedPdf = (label: string) => Buffer.from(`%PDF-1.4\n${label}\nstartxref\n0\n%%EOF\ntrailer\nstartxref\n0\n%%EOF\n`);
const truncatedLinearizedPdf = (label: string) => {
  const full = linearizedPdf(label), firstEof = full.indexOf("%%EOF") + 5;
  return full.subarray(0, firstEof + 8);
};
const bytes = pdf("one selected scanned page"), target = OnbaseTargetSchema.parse({ ...ONBASE_EXAMPLE_TARGET, pageSha256: createHash("sha256").update(bytes).digest("hex") });
const clock = manualClock(new Date("2026-11-02T12:00:00Z"));
const capability = () => mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => 30_000);
const world = (options: Parameters<typeof fakeOnbasePage>[0] = {}) => {
  const fixture = fakeOnbasePage(options), driver = createOnbaseDriver(() => undefined, fixture.page, clock);
  driver.bindSourcePage(target, bytes); return { ...fixture, driver };
};

describe("OnBase semantic import driver", () => {
  it("onbase/prepare — clears queue residue, uses the lookup modal, verifies every keyword and stages one page without a save", async () => {
    const f = world({ queue: 2 });
    const staged = await f.driver.prepareImport(target);
    assert.equal(staged.observedEid, target.ucpathId);
    assert.equal(Reflect.get(staged, "stagedPageState"), "onbase.import.staged");
    assert.ok(f.actions.includes("wait:form:Last Name"));
    assert.ok(f.actions.includes("dispose:form:Last Name"));
    assert.equal(await f.driver.read(ONBASE_DISPLAYED_EID), target.ucpathId);
    assert.equal(f.queued.length, 1); assert.deepEqual(f.queued[0]?.buffer, bytes);
    assert.equal(f.actions.filter(action => action === "click:Remove").length, 2);
    assert.ok(f.actions.includes("click:Select Employee")); assert.ok(f.actions.includes("fill:lookup:UCPath ID"));
    assert.equal(f.actions.includes("click:Import"), false);
  });

  it("onbase/keyset-miss — refuses an employee keyset with no match before Import", async () => {
    const f = world({ noMatch: true });
    await assert.rejects(f.driver.prepareImport(target), (error: unknown) => error instanceof OnbaseImportError && error.reason === "employee-keyset-no-match");
    assert.equal(f.actions.includes("click:Import"), false);
  });

  it("onbase/identity-mismatch — refuses a different employee returned by the keyset before Import", async () => {
    const f = world({ eid: "10800001" });
    await assert.rejects(f.driver.prepareImport(target), (error: unknown) => error instanceof OnbaseImportError && error.reason === "selected-employee-mismatch");
    assert.equal(f.actions.includes("click:Import"), false);
  });

  it.each([{ stalled: true }, { blankDepartment: true }])("refuses stalled or incomplete keysets before Import: %j", async options => {
    const f = world(options);
    await assert.rejects(f.driver.prepareImport(target));
    assert.equal(f.actions.includes("click:Import"), false);
  });

  it("requires the real mutation token, consumes staging before the single click, and checks drift", async () => {
    const f = world(); await f.driver.prepareImport(target);
    await assert.rejects(f.driver.commitImport(target, {} as ReturnType<typeof capability>));
    assert.equal(f.actions.includes("click:Import"), false);
    f.fields.set("form:UCPath ID", "10800001");
    await assert.rejects(f.driver.commitImport(target, capability()), OnbaseImportError);
    assert.equal(f.actions.includes("click:Import"), false);
    const good = world(); await good.driver.prepareImport(target); await good.driver.commitImport(target, capability());
    await assert.rejects(good.driver.commitImport(target, capability()), OnbaseImportError);
    assert.equal(good.actions.filter(action => action === "click:Import").length, 1);
    assert.equal((await good.driver.readSavedImport(target)).state, "present");
  });

  it("a lost click acknowledgement never permits another click and can be reconciled by saved-PDF read-back", async () => {
    const f = world({ lostClick: true }); await f.driver.prepareImport(target);
    await assert.rejects(f.driver.commitImport(target, capability()), /acknowledgement lost/u);
    await assert.rejects(f.driver.commitImport(target, capability()), OnbaseImportError);
    assert.equal((await f.driver.readSavedImport(target)).state, "present");
    assert.equal(f.actions.filter(action => action === "click:Import").length, 1);
  });

  it("onbase/saved-effect — proves exact saved bytes, distinguishes complete absence, duplicate matches and incomplete retrieval", async () => {
    assert.equal((await world({ saved: [{ id: "1", eid: target.ucpathId, bytes }] }).driver.readSavedImport(target)).state, "present");
    assert.equal((await world().driver.readSavedImport(target)).state, "absent");
    assert.equal((await world({ saved: [{ id: "1", eid: target.ucpathId, bytes: pdf("another form") }] }).driver.readSavedImport(target)).state, "absent");
    const saved = [{ id: "1", eid: target.ucpathId, bytes }, { id: "2", eid: target.ucpathId, bytes }];
    assert.equal((await world({ saved }).driver.readSavedImport(target)).state, "ambiguous");
    assert.equal((await world({ incomplete: true }).driver.readSavedImport(target)).state, "unknown");
    await assert.rejects(world({ saved: [{ id: "1", eid: target.ucpathId, bytes }], partialPdf: true }).driver.readSavedImport(target), OnbaseImportError);
    for (const saved of [[{ id: "1", eid: "10800001", bytes }], [{ id: "1", eid: target.ucpathId, bytes, href: "https://example.test/foreign.pdf" }]]) {
      const f = world({ saved }); await assert.rejects(f.driver.readSavedImport(target), OnbaseImportError);
      assert.equal(f.actions.some(action => action.startsWith("download:")), false);
    }
  });

  it("onbase-lookup/presence — counts documents without reading page bytes", async () => {
    const f = world({ saved: [{ id: "1", eid: target.ucpathId, bytes }, { id: "2", eid: target.ucpathId, bytes }], unreadablePdf: true });
    assert.deepEqual(await f.driver.lookupDocuments({ emplId: target.ucpathId }), { state: "present", comparisonMode: "document-presence", matches: 2 });
    assert.equal(f.actions.some(action => action.startsWith("download:") || action === "upload" || action === "click:Import"), false);
    assert.equal((await world().driver.lookupDocuments({ emplId: target.ucpathId })).state, "absent");
    assert.equal((await world({ incomplete: true }).driver.lookupDocuments({ emplId: target.ucpathId })).state, "unknown");
    const blank = world({ saved: [{ id: "1", eid: target.ucpathId, bytes, name: "" }] });
    assert.deepEqual(await blank.driver.lookupDocuments({ emplId: target.ucpathId }),
      { state: "present", comparisonMode: "document-presence", matches: 1 });
    assert.equal(blank.actions.includes("fill:form:Document Name"), false);
    const other = world({ saved: [{ id: "1", eid: target.ucpathId, bytes, name: "OTHER FORM" }] });
    assert.deepEqual(await other.driver.lookupDocuments({ emplId: target.ucpathId }),
      { state: "present", comparisonMode: "document-presence", matches: 1 });
    assert.equal(other.actions.includes("fill:form:Document Name"), false);
    const imported = world({ saved: [{ id: "1", eid: target.ucpathId, bytes, name: "OTHER FORM" }] });
    assert.equal((await imported.driver.readSavedImport(target)).state, "absent");
    assert.equal(imported.actions.includes("fill:form:Document Name"), true);
  });

  it("compares exact page bytes only when requested and preserves uncertainty", async () => {
    const input = { emplId: target.ucpathId, pageSha256: target.pageSha256 };
    const first = { id: "1", eid: target.ucpathId, bytes };
    const saved = [first, { id: "2", eid: target.ucpathId, bytes }];
    assert.equal((await world({ saved }).driver.lookupDocuments(input)).state, "ambiguous");
    assert.deepEqual(await world({ saved: saved.slice(0, 1) }).driver.lookupDocuments(input), { state: "exact-page-present", comparisonMode: "exact-page", matches: 1 });
    assert.deepEqual(await world({ saved: [{ ...first, bytes: pdf("other page") }] }).driver.lookupDocuments(input), { state: "exact-page-absent", comparisonMode: "exact-page" });
    assert.equal((await world({ saved, unreadablePdf: true }).driver.lookupDocuments(input)).state, "unknown");
    assert.equal((await world({ saved, changeDuringDownload: true }).driver.lookupDocuments(input)).state, "unknown");
    assert.equal((await world({ saved: [{ ...first, eid: "10800001" }] }).driver.lookupDocuments(input)).state, "unknown");
    assert.equal((await world({ saved: [...saved, ...saved] }).driver.lookupDocuments(input)).state, "unknown");
    assert.equal((await world({ saved: [{ ...first, id: "malformed" }] }).driver.lookupDocuments(input)).state, "unknown");
    assert.equal((await world({ saved, incomplete: true }).driver.lookupDocuments(input)).state, "unknown");
    assert.equal((await world({ saved: [{ ...first, eid: "10800001" }] }).driver.lookupDocuments({ emplId: target.ucpathId })).state, "unknown");
  });

  it.each([{ partialPdf: true }, { shortPdf: true }, { truncatedPdf: true }])("treats an incomplete PDF response as unknown rather than a found or absent page: %j", async options => {
    const saved = [{ id: "1", eid: target.ucpathId, bytes }];
    const input = { emplId: target.ucpathId, pageSha256: target.pageSha256 };
    assert.equal((await world({ saved, ...options }).driver.lookupDocuments(input)).state, "unknown");
    await assert.rejects(world({ saved, ...options }).driver.readSavedImport(target), OnbaseImportError);
    assert.equal((await world({ saved: [{ ...saved[0], bytes: pdf("other page") }], ...options }).driver.lookupDocuments(input)).state, "unknown");
  });

  it("treats a linearized PDF truncated after an earlier EOF and lacking Content-Length as unknown", async () => {
    const input = { emplId: target.ucpathId, pageSha256: target.pageSha256 };
    const truncated = truncatedLinearizedPdf("one selected scanned page");
    const other = truncatedLinearizedPdf("other page");
    assert.equal(truncated.includes(Buffer.from("%%EOF")), true);
    assert.equal(truncated.subarray(-5).equals(Buffer.from("%%EOF")), false);
    assert.equal((await world({ saved: [{ id: "1", eid: target.ucpathId, bytes: truncated }], omitContentLength: true }).driver.lookupDocuments(input)).state, "unknown");
    await assert.rejects(world({ saved: [{ id: "1", eid: target.ucpathId, bytes: truncated }], omitContentLength: true }).driver.readSavedImport(target), OnbaseImportError);
    assert.equal((await world({ saved: [{ id: "1", eid: target.ucpathId, bytes: other }], omitContentLength: true }).driver.lookupDocuments(input)).state, "unknown");
  });

  it("accepts a complete PDF whose Content-Length is the encoded size", async () => {
    const saved = [{ id: "1", eid: target.ucpathId, bytes }];
    const other = [{ id: "1", eid: target.ucpathId, bytes: pdf("another form") }];
    const input = { emplId: target.ucpathId, pageSha256: target.pageSha256 };
    assert.deepEqual(await world({ saved, encodedPdf: true }).driver.lookupDocuments(input), { state: "exact-page-present", comparisonMode: "exact-page", matches: 1 });
    assert.equal((await world({ saved, encodedPdf: true }).driver.readSavedImport(target)).state, "present");
    assert.deepEqual(await world({ saved: other, encodedPdf: true }).driver.lookupDocuments(input), { state: "exact-page-absent", comparisonMode: "exact-page" });
    assert.equal((await world({ saved: other, encodedPdf: true }).driver.readSavedImport(target)).state, "absent");
  });

  it.each([
    ["an empty body", Buffer.alloc(0)],
    ["an error page", Buffer.from("<html>unavailable</html>")],
  ] as const)("treats %s served as application/pdf with a matching Content-Length as unreadable", async (_label, body) => {
    const saved = [{ id: "1", eid: target.ucpathId, bytes: body }];
    const input = { emplId: target.ucpathId, pageSha256: target.pageSha256 };
    assert.equal((await world({ saved }).driver.lookupDocuments(input)).state, "unknown");
    await assert.rejects(world({ saved }).driver.readSavedImport(target), OnbaseImportError);
  });

  it("treats a digest match as complete and a length-matched non-match as a different page", async () => {
    const trailingBytes = Buffer.concat([bytes, Buffer.from("\n%extra")]);
    const trailingTarget = OnbaseTargetSchema.parse({ ...target, pageSha256: createHash("sha256").update(trailingBytes).digest("hex") });
    const input = { emplId: target.ucpathId, pageSha256: trailingTarget.pageSha256 };
    const matched = [{ id: "1", eid: target.ucpathId, bytes: trailingBytes }];
    const other = [{ id: "1", eid: target.ucpathId, bytes: Buffer.concat([pdf("another form"), Buffer.from("\n%extra")]) }];
    assert.equal((await world({ saved: matched }).driver.readSavedImport(trailingTarget)).state, "present");
    assert.deepEqual(await world({ saved: matched }).driver.lookupDocuments(input), { state: "exact-page-present", comparisonMode: "exact-page", matches: 1 });
    assert.equal((await world({ saved: other }).driver.readSavedImport(trailingTarget)).state, "absent");
    assert.deepEqual(await world({ saved: other }).driver.lookupDocuments(input), { state: "exact-page-absent", comparisonMode: "exact-page" });
    assert.equal((await world({ saved: other, omitContentLength: true }).driver.lookupDocuments(input)).state, "unknown");
  });

  it("fails revoked authority and foreign application routes before page actions", async () => {
    const f = fakeOnbasePage(), driver = createOnbaseDriver(() => { throw new Error("authority revoked"); }, f.page, clock);
    assert.throws(() => driver.bindSourcePage(target, bytes), /authority revoked/u);
    await assert.rejects(world({ foreignRoute: true }).driver.prepareImport(target), OnbaseImportError);
    assert.equal(f.actions.length, 0);
  });

  it.each(["UCPath ID", "Document Name"])("refuses an ignored %s filter before submitting a retrieval", async ignoredFilter => {
    const f = world({ ignoredFilter });
    await assert.rejects(f.driver.readSavedImport(target), OnbaseImportError);
    assert.equal(f.actions.includes("click:Find"), false); assert.equal(f.actions.includes("click:Import"), false);
  });

  it("refuses stale results, filter drift, duplicate document IDs and unreadable saved bytes", async () => {
    await assert.rejects(world({ staleResults: true }).driver.readSavedImport(target));
    const saved = [{ id: "1", eid: target.ucpathId, bytes }];
    await assert.rejects(world({ saved, changeDuringDownload: true }).driver.readSavedImport(target), OnbaseImportError);
    await assert.rejects(world({ saved, unreadablePdf: true }).driver.readSavedImport(target), OnbaseImportError);
    assert.equal((await world({ saved: [...saved, ...saved] }).driver.readSavedImport(target)).state, "unknown");
    const f = world(); await f.driver.prepareImport(target);
    f.fields.set("form:Document Types", "A different type");
    await assert.rejects(f.driver.commitImport(target, capability()), OnbaseImportError);
    assert.equal(f.actions.includes("click:Import"), false);
  });
});
