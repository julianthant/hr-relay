import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { noticeSections } from "../../../../src/dashboard/surfaces/notifications/notice-rows-model.js";
import type { NotificationItem } from "../../../../src/dashboard/surfaces/notifications/notifications-view-model.js";

const done = (id: string, subject: string, extra: Partial<NotificationItem> = {}): NotificationItem => ({
  id, kind: "run", title: "Run completed", subject, workflow: "Onboarding", detail: "Done.", tone: "positive", age: "", at: "2026-08-03T19:00:00.000Z",
  read: false, action: "Open log", destination: { kind: "none" }, event: { kind: "verified-done", text: "Done" }, mode: "live", ...extra });
const rows = (...items: readonly NotificationItem[]) => noticeSections(items).flatMap(section => section.rows);
const ids = (...items: readonly NotificationItem[]) => rows(...items).map(row => row.items.map(item => item.id));
const PEOPLE = ["Morrow, Bea", "Okafor, Ines", "Abara, Femi", "Castellan, Rui", "Lind, Nora"];

it("classifies each notice once with standing notices ahead of history", () => {
  const standing = done("active", "Example", { standing: true, readOnlyHistory: true });
  const items = [standing, done("earlier", "Example", { readOnlyHistory: true })];
  let reads = 0;
  Object.defineProperty(items, 0, { get() {
    reads++;
    return standing;
  } });
  assert.deepEqual(noticeSections(items).map(section => section.label), ["Needs you", "History"]);
  assert.equal(reads, 1);
});

describe("one row for one event", () => {
  it.each([
    [1, "Bea Morrow in Onboarding"],
    [2, "Bea Morrow and Ines Okafor in Onboarding"],
    [3, "Bea Morrow, Ines Okafor and Femi Abara in Onboarding"],
    [5, "Bea Morrow, Ines Okafor and 3 more in Onboarding"],
  ])("names %i people and counts everyone not shown", (count, expected) => {
    assert.deepEqual(rows(...PEOPLE.slice(0, count).map(name => done(name, name))).map(row => [row.text, row.detail]), [["Done", expected]]);
  });

  it.each([
    ["another kind", { event: { kind: "run-failed", text: "Done" } }],
    ["another text", { event: { kind: "verified-done", text: "Saved" } }],
    ["a read event", { read: true }],
    ["a dry run", { mode: "dry-run" as const }],
    ["another day", { at: "2026-08-01T19:00:00.000Z" }],
    ["a deleted run", { gone: true }],
  ])("keeps %s apart", (_name, extra) => {
    assert.deepEqual(ids(done("a", "A"), done("b", "B", extra)), [["a"], ["b"]]);
  });

  it("says Dry run on the detail line of a dry run only", () => {
    const failed = { event: { kind: "run-failed", text: "Kronos stopped" } };
    assert.deepEqual(rows(done("a", "Morrow, Bea", failed), done("b", "Okafor, Ines", { ...failed, mode: "dry-run" })).map(row => [row.text, row.detail]),
      [["Kronos stopped", "Bea Morrow in Onboarding"], ["Kronos stopped", "Ines Okafor in Onboarding · Dry run"]]);
  });

  it("never groups runs whose mode is unknown, nor an unknown kind", () => {
    const { mode: _mode, ...unknownMode } = done("a", "A");
    const { event: _event, ...unknownKind } = done("c", "Morrow, Bea");
    assert.deepEqual(ids(unknownMode, { ...unknownMode, id: "b" }), [["a"], ["b"]]);
    const found = rows(unknownKind, { ...unknownKind, id: "d" });
    assert.deepEqual(found.map(row => [row.text, row.detail]), Array(2).fill(["Run completed", "Bea Morrow in Onboarding · Done."]));
  });

  it("counts repeats of one person and drops the workflow when people differ in it", () => {
    assert.equal(rows(done("a", "Morrow, Bea", { count: 2 }), done("b", "Morrow, Bea"))[0].detail, "Bea Morrow in Onboarding, 3 times");
    assert.equal(rows(done("a", "10555001"), done("b", "Morrow, Bea", { workflow: "Separations" }))[0].detail, "ID 10555001 and Bea Morrow");
    assert.equal(rows(done("a", ""), done("b", ""))[0].detail, "2 runs in Onboarding");
  });

  it("counts two people with one displayed name as two, and one person known two ways as one", () => {
    const eid = (digit: string) => ({ personKey: `eid:${digit.repeat(64)}` });
    assert.equal(rows(done("a", "Morrow, Bea", eid("a")), done("b", "Morrow, Bea", eid("b")))[0].detail, "Bea Morrow and Bea Morrow in Onboarding");
    assert.equal(rows(done("a", "Morrow, Bea", eid("a")), done("b", "Morrow, Bea", eid("a")))[0].detail, "Bea Morrow in Onboarding, 2 times");
    assert.equal(rows(done("a", "Morrow, Bea", eid("a")), done("b", "Morrow, Bea", { personKey: `email:${"c".repeat(64)}` }))[0].detail, "Bea Morrow in Onboarding, 2 times");
  });

  it.each([
    ["Montgomery, Alexandria Jane · EID 10554120", "Alexandria Jane Montgomery · EID 10554120"],
    ["Morrow, Bea, Jr.", "Morrow, Bea, Jr."],
    ["Separation 5017", "Separation 5017"],
  ])("reads the name %s first name first where it is plain", (subject, expected) => {
    assert.equal(rows(done("a", subject, { workflow: "" }))[0].detail, expected);
  });

  it("puts what needs an answer first under Needs you", () => {
    const urgent = { priority: true, tone: "danger" as const };
    const sections = noticeSections([done("done", "A"), done("failed", "B", { ...urgent, event: { kind: "run-failed", text: "Kronos stopped" } }),
      done("review", "C", { ...urgent, first: true, event: { kind: "gate-opened", text: "Waiting for review" } })]);
    assert.deepEqual(sections.map(section => [section.label, section.rows.map(row => row.items[0].id)]), [["Needs you", ["review", "failed"]], ["Earlier", ["done"]]]);
  });
});
