// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it, onTestFinished, vi } from "vitest";
import { typeDateKeys } from "../../../support/helpers/dashboard/date-keys.js";
import { JOB_END_DATE, savedJobEndDate } from "./settings.editor-harness.js";

const PREVENT_SLEEP = "preferences.preventSleepWhileRunning";
const saveTimer = () => act(async () => {
  await vi.advanceTimersByTimeAsync(701);
});

it.each([
  { typed: "with its day cleared", shows: "06/dd/2027", keys: [["day", ["Backspace", "Backspace"]]], left: "06/19/2027" },
  { typed: "with another day typed, then cleared", shows: "06/dd/2027", keys: [["day", ["2", "0"]], ["day", ["Backspace", "Backspace"]]], left: "06/19/2027" },
  { typed: "with every part cleared", shows: "mm/dd/yyyy", left: "06/19/2027",
    keys: [["month", ["Backspace"]], ["day", ["Backspace", "Backspace"]], ["year", ["Backspace", "Backspace", "Backspace", "Backspace"]]] },
  { typed: "with another day and a short year", shows: "06/20/20", keys: [["day", ["2", "0"]], ["year", ["2", "0"]]], left: "06/19/2027" },
  { typed: "with year 0", shows: "06/19/0", keys: [["year", ["0"]]], left: "06/19/2027" },
  { typed: "typed as 02/30", shows: "02/30/2027", keys: [["day", ["3", "0"]], ["month", ["2"]]], left: "06/19/2027" },
] as const)("sends no job-end date $typed, nor after the field is left", async ({ shows, keys, left }) => {
  const { part, shown, sent } = await savedJobEndDate("06/19/2027");
  vi.useFakeTimers();
  for (const [type, typedKeys] of keys) await typeDateKeys(part(type), typedKeys, false);
  assert.equal(shown(), shows);
  await saveTimer();
  assert.deepEqual([sent(), shown()], [[], shows]);
  await typeDateKeys(part("day"), []);
  await saveTimer();
  assert.deepEqual([sent(), shown()], [[], left]);
});

it("shows the saved job-end date again when Enter is pressed on an empty day", async () => {
  const { part, shown, sent } = await savedJobEndDate("06/19/2027");
  vi.useFakeTimers();
  await typeDateKeys(part("day"), ["Backspace", "Backspace", "Enter"], false);
  await saveTimer();
  assert.deepEqual([sent(), shown()], [[], "06/19/2027"]);
});

it("sends no job-end date between two slow presses of Backspace", async () => {
  const { part, shown, sent } = await savedJobEndDate("06/19/2027");
  vi.useFakeTimers();
  await typeDateKeys(part("day"), ["Backspace"], false);
  assert.equal(shown(), "06/01/2027");
  await saveTimer();
  assert.deepEqual(sent(), []);
  await typeDateKeys(part("day"), ["Backspace"]);
  await saveTimer();
  assert.deepEqual([sent(), shown()], [[], "06/19/2027"]);
});

it.each([
  { how: "while the field keeps the focus", keys: ["2", "0"], leave: false, date: "06/20/2027" },
  { how: "when a day finished with Backspace is left", keys: ["Backspace"], leave: true, date: "06/01/2027" },
])("sends a complete job-end date once $how", async ({ keys, leave, date }) => {
  const { part, sent } = await savedJobEndDate("06/19/2027");
  vi.useFakeTimers();
  await typeDateKeys(part("day"), keys, leave);
  await saveTimer();
  await saveTimer();
  assert.deepEqual(sent(), [{ [JOB_END_DATE]: { set: date } }]);
});

it.each([
  { running: "another setting's save", first: PREVENT_SLEEP },
  { running: "its own save", first: JOB_END_DATE },
])("sends a job-end date finished with Backspace once when $running ends", async ({ first }) => {
  const { page, part, shown, sent, release } = await savedJobEndDate("06/19/2027", {}, "held");
  vi.useFakeTimers();
  const toggle = page.querySelector<HTMLInputElement>(`[data-settings-path="${PREVENT_SLEEP}"] input`) ?? assert.fail("Settings has no sleep switch");
  if (first === PREVENT_SLEEP) await act(async () => toggle.click());
  await typeDateKeys(part("month"), ["0", "6"], false);
  await typeDateKeys(part("day"), ["2", "0"], false);
  await typeDateKeys(part("year"), ["2", "0", "2", "7"], false);
  await saveTimer();
  assert.deepEqual(sent().map(patch => Object.keys(patch)), [[first]]);
  await typeDateKeys(part("day"), ["Backspace"]);
  await saveTimer();
  assert.deepEqual([sent().length, shown()], [1, "06/02/2027"]);
  await act(async () => release());
  await saveTimer();
  await saveTimer();
  assert.deepEqual([sent().slice(1), shown()], [[{ [JOB_END_DATE]: { set: "06/02/2027" } }], "06/02/2027"]);
});

it.each([
  { platform: "MacIntel", shortcut: "Cmd+Z", modifier: { metaKey: true } },
  { platform: "MacIntel", shortcut: "Ctrl+Z", modifier: { ctrlKey: true } },
  { platform: "Win32", shortcut: "Ctrl+Z", modifier: { ctrlKey: true } },
])("does not send a job-end date taken back with $shortcut on $platform when the field is left", async ({ platform, modifier }) => {
  const system = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  onTestFinished(() => system.mockRestore());
  const { part, shown, sent } = await savedJobEndDate("06/19/2027");
  vi.useFakeTimers();
  await typeDateKeys(part("day"), ["2", "0"], false);
  assert.equal(shown(), "06/20/2027");
  await act(async () => {
    part("day").dispatchEvent(new KeyboardEvent("keydown", { key: "z", ...modifier, bubbles: true, cancelable: true }));
  });
  assert.equal(shown(), "06/19/2027");
  await typeDateKeys(part("day"), []);
  await saveTimer();
  assert.deepEqual([sent(), shown()], [[], "06/19/2027"]);
});

it("sends a refused job-end date once and never again when the field is left", async () => {
  const { part, shown, sent } = await savedJobEndDate("06/19/2027", {}, "refused");
  vi.useFakeTimers();
  await typeDateKeys(part("day"), ["ArrowUp"], false);
  await saveTimer();
  const once = [{ [JOB_END_DATE]: { set: "06/20/2027" } }];
  assert.deepEqual([sent(), shown()], [once, "06/19/2027"]);
  await typeDateKeys(part("day"), []);
  await saveTimer();
  assert.deepEqual([sent(), shown()], [once, "06/19/2027"]);
});

it.each([
  { typed: "nothing", keys: [], while: "06/21/2027" },
  { typed: "an empty day", keys: ["Backspace", "Backspace"], while: "06/dd/2027" },
])("shows a job-end date saved elsewhere after $typed was typed and sends nothing", async ({ keys, while: during }) => {
  const { part, shown, sent, saveElsewhere } = await savedJobEndDate("06/19/2027");
  vi.useFakeTimers();
  await typeDateKeys(part("day"), keys, false);
  await act(async () => saveElsewhere("06/21/2027"));
  assert.equal(shown(), during);
  await typeDateKeys(part("day"), []);
  await saveTimer();
  assert.deepEqual([sent(), shown()], [[], "06/21/2027"]);
});
