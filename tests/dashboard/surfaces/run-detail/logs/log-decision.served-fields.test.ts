// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import { RunDecisionWireSchema } from "../../../../../src/models/dashboard/run-decision.js";
import { LogDecisionBlock, type DecisionAnswerHandler } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import { typeDateKeys, typeFocusedDate } from "../../../../support/helpers/dashboard/date-keys.js";
import { pressMouse, settleFocus } from "../../../../support/helpers/dashboard/mouse-press.js";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const send = (actionKey: string) => ({ via: "action" as const, actionKey });
const served = (extra: Record<string, unknown>, options: unknown[]) => RunDecisionWireSchema.parse({ type: "write-parked", title: "Did it save?", options, ...extra });
const render = async (decision: ReturnType<typeof served>, message?: string, onAnswer: DecisionAnswerHandler = () => undefined) => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  await act(async () => root.render(createElement(LogDecisionBlock, { decision: { title: decision.title, state: "parked", ...(message === undefined ? {} : { message }), served: decision }, onAnswer })));
  return { host, done: async () => { await act(async () => root.unmount()); host.remove(); } };
};

it("shows the served context line instead of the step message, and the served dropdown label", async () => {
  const { host, done } = await render(served({ context: "UCPath did not confirm the save.", choiceLabel: "Answer" },
    [{ id: "check-again", label: "Check again", hint: "Read it again.", send: send("a") }, { id: "didnt-land", label: "It didn't land", hint: "Nothing was sent.", send: send("b") }]), "Write intent 1 is parked");
  try {
    assert.match(host.textContent ?? "", /UCPath did not confirm the save\./u);
    assert.doesNotMatch(host.textContent ?? "", /Write intent/u);
    assert.match(host.textContent ?? "", /Answer/u);
    assert.doesNotMatch(host.textContent ?? "", /Next step/u);
  } finally { await done(); }
});

it("shows the hire review's split legal and preferred names before approval", async () => {
  const context = "Legal: last Smith, first Jonathan, middle Michael · Preferred: last Smith, first Jon";
  const { host, done } = await render(RunDecisionWireSchema.parse({ type: "review-before-write", title: "Review before write", context,
    options: [{ id: "new-hire", label: "Approve new hire", hint: "File a new hire.", send: { via: "gate-arm", gateNodeId: "hire-review", expectedVersion: 7, arm: "new-hire" } }] }));
  try { assert.match(host.textContent ?? "", new RegExp(context.replaceAll(".", "\\."), "u")); } finally { await done(); }
});

it("prefills a served text input with the rejected value", async () => {
  const { host, done } = await render(served({ type: "correct-value", title: "Enter the EID" }, [{ id: "retry-with-value", label: "Enter EID", hint: "Start again.", send: { via: "start-plan" },
    input: { kind: "text", label: "Employee ID", pattern: "^10\\d{6}$", prefill: "1003187" } }]));
  try {
    assert.equal(host.querySelector("h4")?.textContent, "Enter the EID");
    assert.equal(host.querySelector<HTMLInputElement>("input")?.value, "1003187");
    assert.equal([...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Enter EID")?.disabled, true, "the rejected value does not match the pattern");
  } finally { await done(); }
});

it("draws the served reference comparison before Continue anyway", async () => {
  const { host, done } = await render(RunDecisionWireSchema.parse({
    type: "review-before-write", title: "Start date differs from the spreadsheet", context: "Sample roster › Spring 2026, row 14",
    strip: { label: "Start date", value: "09/01/2026", outcome: "Spreadsheet: 08/25/2026" },
    options: [{ id: "continue", label: "Continue anyway", send: { via: "gate-arm", gateNodeId: "reference-field-review-start", expectedVersion: 3, arm: "continue" } }],
  }));
  try {
    assert.equal(host.querySelector("h4")?.textContent, "Start date differs from the spreadsheet");
    assert.match(host.textContent ?? "", /Sample roster › Spring 2026, row 14Start date09\/01\/2026Spreadsheet: 08\/25\/2026Continue anyway/u);
  } finally { await done(); }
});

it("types into the served date after one press there while its calendar is open", async () => {
  const { host, done } = await render(served({ title: "Enter the start date" }, [{ id: "use-date", label: "Use date", recommended: true, send: send("a"), input: { kind: "date", label: "Start date" } }]));
  try {
    await act(async () => host.querySelector<HTMLElement>('button[aria-label="Choose start date"]')?.click());
    await settleFocus();
    assert.ok(document.querySelector('[role="grid"]') !== null, "the calendar did not open");
    const day = host.querySelector<HTMLElement>('[role="spinbutton"][data-type="day"]');
    assert.ok(day, "the served date has no day");
    await pressMouse(day);
    assert.ok(document.querySelector('[role="grid"]') === null, "the calendar stayed open");
    await typeFocusedDate(["2", "0"]);
    assert.equal(day.textContent, "20");
  } finally {
    await done();
  }
});

async function typedStartDate() {
  const sent: (string | undefined)[] = [];
  const decision = served({ title: "Enter the start date" }, [{ id: "use-date", label: "Use date", recommended: true, send: send("a"), input: { kind: "date", label: "Start date" } }]);
  const { host, done } = await render(decision, undefined, (_option, answer) => {
    sent.push(answer.date);
  });
  const part = (type: string) => host.querySelector<HTMLElement>(`[role="spinbutton"][data-type="${type}"]`) ?? assert.fail(`the served date has no ${type}`);
  const confirm = () => host.querySelector<HTMLButtonElement>('button[type="submit"]') ?? assert.fail("the decision has no confirm button");
  const openCalendar = async () => {
    await act(async () => host.querySelector<HTMLElement>('button[aria-label="Choose start date"]')?.click());
    await settleFocus();
    assert.ok(document.querySelector('[role="grid"]') !== null, "the calendar did not open");
  };
  await typeDateKeys(part("month"), ["1", "0"]);
  await typeDateKeys(part("day"), ["0", "5"]);
  await typeDateKeys(part("year"), ["2", "0", "2", "6"]);
  assert.equal(confirm().disabled, false);
  return { sent, part, confirm, openCalendar, done };
}

it("never sends the old date when a short year was typed before its calendar opened", async () => {
  const { sent, part, confirm, openCalendar, done } = await typedStartDate();
  try {
    await typeDateKeys(part("year"), ["2", "0"], false);
    await openCalendar();
    await pressMouse(confirm());
    assert.deepEqual(sent, []);
    assert.equal(part("year").textContent, "20");
    assert.equal(confirm().disabled, true);
    await typeDateKeys(part("year"), ["2", "0", "2", "7"]);
    await pressMouse(confirm());
    assert.deepEqual(sent, ["2027-10-05"]);
  } finally {
    await done();
  }
});

const NO_DATES = [
  { shows: "10/dd/2026", keys: [["day", ["Backspace", "Backspace"]]] },
  { shows: "mm/05/2026", keys: [["month", ["Backspace", "Backspace"]]] },
  { shows: "10/05/yyyy", keys: [["year", ["Backspace", "Backspace", "Backspace", "Backspace"]]] },
  { shows: "10/05/20", keys: [["year", ["2", "0"]]] },
  { shows: "10/05/0", keys: [["year", ["0"]]] },
  { shows: "02/30/2026", keys: [["day", ["3", "0"]], ["month", ["2"]]] },
  { shows: "11/31/2026", keys: [["day", ["3", "1"]], ["month", ["1", "1"]]] },
] as const;

it.each(NO_DATES.flatMap(row => ["closed", "open"].map(calendar => ({ ...row, calendar }))))("offers and sends no date while it shows $shows with the calendar $calendar", async ({ shows, keys, calendar }) => {
  const { sent, part, confirm, openCalendar, done } = await typedStartDate();
  try {
    for (const [type, typed] of keys) await typeDateKeys(part(type), typed, false);
    assert.deepEqual([["month", "day", "year"].map(type => part(type).textContent).join("/"), confirm().disabled], [shows, true]);
    if (calendar === "open") await openCalendar();
    await pressMouse(confirm());
    assert.equal(sent.length, 0);
    assert.equal(confirm().disabled, true);
    await typeDateKeys(part("day"), []);
    assert.doesNotMatch(["month", "day", "year"].map(type => part(type).textContent).join("/"), /^\d{2}\/\d{2}\/\d{4}$/u);
    await typeDateKeys(part("day"), ["0", "6"]);
    await typeDateKeys(part("month"), ["1", "1"]);
    await typeDateKeys(part("year"), ["2", "0", "2", "7"]);
    await pressMouse(confirm());
    assert.deepEqual(sent, ["2027-11-06"]);
  } finally {
    await done();
  }
});

it("sends the day just cleared after it is picked again in the calendar", async () => {
  const { sent, part, confirm, openCalendar, done } = await typedStartDate();
  try {
    await typeDateKeys(part("day"), ["Backspace"], false);
    assert.equal(part("day").getAttribute("data-placeholder"), "true");
    await openCalendar();
    await act(async () => document.querySelector<HTMLElement>('[role="button"][aria-label*="October 5, 2026"]')?.click());
    await settleFocus();
    assert.equal(part("day").textContent, "05");
    await pressMouse(confirm());
    assert.deepEqual(sent, ["2026-10-05"]);
  } finally {
    await done();
  }
});
