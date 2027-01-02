// @vitest-environment jsdom
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { act } from "react";
import { afterEach, it } from "vitest";
import { ONBOARDING_DOCUMENTS_DIRECTORY_NAME } from "../../../../src/models/config/schema.js";
import { CRM_DOCUMENT_ROSTER_FIELDS } from "../../../../src/models/workflows/crm-doc-download/documents.js";
import { buttonsIn, createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { buttonName, chooseReference } from "../../../support/helpers/dashboard/run-start-dialog-controls.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);
type Relay = Awaited<ReturnType<typeof world.open>>;
const dialog = () => document.querySelector('[role="dialog"]');
const button = (label: string) => buttonsIn(dialog() ?? document).find(node => buttonName(node) === label);

async function startBatch(relay: Relay) {
  await relay.show();
  await relay.press(() => document.querySelector('[aria-label="Queue header"]'), /^Start run$/u);
  await relay.press(dialog, /^CRM Document Download$/u);
  const input = await relay.waitFor(() => dialog()?.querySelector("textarea"), "the batch field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, "10000001; two@example.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await relay.waitFor(() => button("Add spreadsheet")?.disabled === false ? true : undefined, "the roster picker");
  assert.equal(button("Next")?.disabled, true);
  await relay.press(dialog, /^Add spreadsheet$/u);
  await relay.type(() => document, "Find a spreadsheet", "Incomplete roster");
  const invalid = await relay.waitFor(() => [...document.querySelectorAll('[role="menuitem"]')]
    .find(item => item.textContent?.includes("Incomplete roster")), "the incompatible spreadsheet");
  assert.equal(invalid.getAttribute("aria-disabled"), "true");
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Find a spreadsheet"]');
  assert.ok(search);
  await act(async () => {
    search.focus();
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await chooseReference("Contact roster");
  await relay.waitFor(() => button("Next")?.disabled === false ? true : undefined, "the compatible roster");
  await act(async () => {
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  await relay.waitFor(() => button("Start run")?.disabled === false ? true : undefined, "Start run");
  assert.match(dialog()?.textContent ?? "", /This workflow does not support dry runs/u);
  assert.ok(button("Dry run") === undefined);
  assert.ok(dialog()?.querySelector('[role="switch"][aria-label="Dry run"]') === null);
  await relay.press(dialog, /^Start run$/u);
  const first = await relay.waitFor(() => relay.stored.runs()[0], "one CRM batch");
  await relay.ends(first.runId, "done");
  assert.equal(relay.stored.runs().length, 1);
  return first.runId;
}

async function archiveFromLogs(relay: Relay, runId: string, directory: string) {
  await relay.show(undefined, undefined, relay.stored.runDay(runId));
  const row = await relay.waitFor(() => document.querySelector(`[data-demo-row-id="${runId}"]`), "the completed batch");
  assert.match(row.textContent ?? "", /Done/u);
  const open = row.querySelector<HTMLButtonElement>("button[data-queue-open]");
  assert.ok(open);
  await act(async () => { open.click(); });
  const logs = () => document.querySelector('[aria-label="Run logs"]');
  const panel = () => document.querySelector('[aria-label="Selected run logs"]');
  const toggle = await relay.waitFor(() => panel()?.querySelector<HTMLButtonElement>('button[aria-label="View logs"], button[aria-label="View data"]'), "the run panel");
  if (toggle.getAttribute("aria-label") === "View logs") await relay.press(panel, /^View logs$/u);
  await relay.press(panel, /^Package worksheet archives/u);
  const path = await relay.waitFor(() => [...logs()?.querySelectorAll("[data-log-field]") ?? []]
    .find(field => field.textContent?.includes("Archive path in Documents"))?.querySelector("dd")?.textContent, "the saved ZIP path");
  assert.equal(path, `${runId}/July 6/July 6.zip`);
  return readFileSync(join(directory, path));
}

it("starts a mixed CRM batch by keyboard and retrieves both runs' worksheet archives from Queue and Logs", async () => {
  let directory = "";
  const relay = await world.open(undefined, undefined, profile => {
    directory = join(profile.stateRoot, "files", ONBOARDING_DOCUMENTS_DIRECTORY_NAME);
  });
  await relay.importSpreadsheet({ name: "Incomplete roster", sheet: "People", fields: ["email"], rows: [["one@example.test"]] });
  const roster = await relay.importSpreadsheet({ name: "Contact roster", sheet: "July 6", fields: CRM_DOCUMENT_ROSTER_FIELDS,
    rows: [["one@example.test", "Legal", "Fixture", "", null, null, null],
      ["two@example.test", "Second", "Fixture", "", null, null, null]] });
  const first = await startBatch(relay);
  const original = await archiveFromLogs(relay, first, directory);
  const zip = await JSZip.loadAsync(original);
  assert.deepEqual(Object.keys(zip.files), ["Fixture, Legal EID/Signed Offer Letter.pdf", "Fixture, Second EID/Signed Offer Letter.pdf"]);
  assert.equal(await zip.file("Fixture, Legal EID/Signed Offer Letter.pdf")?.async("string"), "%PDF-1.7 synthetic one");
  assert.equal(await zip.file("Fixture, Second EID/Signed Offer Letter.pdf")?.async("string"), "%PDF-1.7 synthetic two");
  const second = await relay.start("crm-doc-download", { people: "10000001" }, { workbookReferences: [roster] });
  await relay.ends(second, "done");
  const other = await JSZip.loadAsync(await archiveFromLogs(relay, second, directory));
  assert.deepEqual(Object.keys(other.files), ["Fixture, Legal EID/Signed Offer Letter.pdf"]);
  assert.deepEqual(await archiveFromLogs(relay, first, directory), original);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
  assert.deepEqual(relay.stored.startOutcomes().map(result => [result.workflow, result.state]),
    [["crm-doc-download", "applied"], ["crm-doc-download", "applied"]]);
}, 180_000);
