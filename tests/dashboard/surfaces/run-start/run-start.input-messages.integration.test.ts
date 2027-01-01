// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { act } from "react";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

const open = (id: string) => {
  const descriptor = DESCRIPTORS.find(flow => flow.id === id);
  assert.ok(descriptor?.surfaces.inputRun);
  const workflow = { ...h.WORKFLOWS[0], workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
    steps: projectStartSteps(descriptor), inputRun: { state: "present" as const, surface: descriptor.surfaces.inputRun } };
  return h.openDialog(h.stubClient({}), { workflows: [workflow], panelWorkflowId: id });
};
const pickMatch = async () => {
  const match = document.querySelector<HTMLInputElement>('input[type="radio"][value="match"]');
  assert.ok(match);
  await act(async () => match.click());
};
const RAW = /invalid_format|"origin"|input-run|parser rule|\[\s*\{/u;

describe("typed input refusals read as one plain sentence and keep their parsed row", () => {
  it("accepts the mock's Match sample with a dashed SSN as one run", async () => {
    const dialog = await open("person-lookup");
    await pickMatch();
    await dialog.type("Lee, Jordan, x, 123-45-6789");
    assert.match(dialog.text(), /Parsed input1 run/u);
    assert.match(dialog.text(), /Lee, Jordan, x, \[masked\]/u);
    assert.doesNotMatch(dialog.text(), /Correct the marked entry/u);
    assert.doesNotMatch(dialog.text(), RAW);
  });

  it("refuses \"Lee, Jordan, x, x\" with the mock's sentence and still shows its row", async () => {
    const dialog = await open("person-lookup");
    await pickMatch();
    await dialog.type("Lee, Jordan, x, x");
    assert.match(dialog.text(), /Match needs DOB or SSN; both cannot be x/u);
    assert.match(dialog.text(), /Parsed input/u);
    assert.match(dialog.text(), /Lee, Jordan, x, x/u);
    assert.doesNotMatch(dialog.text(), RAW);
    const box = dialog.typedInput();
    assert.equal(box.getAttribute("aria-invalid"), "true");
    assert.equal(document.getElementById(box.getAttribute("aria-describedby") ?? "")?.textContent, "Match needs DOB or SSN; both cannot be x");
    const search = document.querySelector<HTMLInputElement>('input[type="radio"][value="search"]');
    assert.ok(search);
    await act(async () => search.click());
    await dialog.type("Example, Person");
    assert.match(dialog.text(), /Parsed input1 run/u);
    assert.equal(box.getAttribute("aria-invalid"), null);
    assert.equal(box.getAttribute("aria-describedby"), null);
    assert.equal(dialog.disabled("Next"), false);
  });

  it("says what Match expects when an entry has too few parts", async () => {
    const dialog = await open("person-lookup");
    await pickMatch();
    await dialog.type("Lee");
    assert.equal(document.querySelector('[data-notice][role="alert"]')?.textContent, "Use Last, First, DOB, SSN; separate people with semicolons");
  });

  it("associates the Kuali document format with the Separations editor until correction", async () => {
    const dialog = await open("separations");
    await dialog.type("abc; 12; 123456789");
    assert.match(dialog.text(), /Parsed input/u);
    assert.doesNotMatch(dialog.text(), RAW);
    const box = dialog.typedInput();
    const notice = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    assert.ok(notice?.closest("footer"));
    assert.equal(notice?.textContent, "Enter a Kuali document number (three to eight digits, the number printed at the top of the separation request)");
    assert.equal(box.getAttribute("aria-invalid"), "true");
    assert.equal(dialog.disabled("Next"), true);
    await dialog.type("4502");
    assert.equal(box.getAttribute("aria-invalid"), null);
    assert.equal(box.getAttribute("aria-describedby"), null);
    assert.equal(notice?.isConnected, false);
    assert.equal(dialog.disabled("Next"), false);
  });

  it("starts Work-Study on the dashboard day and explains rejected employee IDs", async () => {
    const dialog = await open("work-study");
    const date = document.body.querySelector<HTMLInputElement>('input[aria-label="Effective date"]');
    assert.ok(date);
    assert.match(date.value, /^\d{2}\/\d{2}\/\d{4}$/u);
    assert.doesNotMatch(dialog.text(), /Choose a valid effective date/u);
    const box = dialog.typedInput();
    for (const invalid of ["abc", "10000", "100000", "1000000", "11000001", "100000001"]) {
      await dialog.type(invalid);
      assert.equal(box.getAttribute("aria-invalid"), "true");
      const notice = document.getElementById(box.getAttribute("aria-describedby") ?? "");
      assert.equal(notice?.textContent, "Enter an employee ID (eight digits beginning 10)");
      assert.equal(dialog.disabled("Next"), true);
      assert.doesNotMatch(dialog.text(), RAW);
    }
  });

  it("keeps Next off for an ambiguous paste until each person is separate", async () => {
    const dialog = await open("person-lookup");
    await dialog.type("10000001, Bad!!, 12");
    assert.doesNotMatch(dialog.text(), /Correct the marked entry/u);
    assert.equal(dialog.disabled("Next"), true);
    assert.equal(document.querySelector('[data-notice][role="alert"]')?.textContent, "Check row 1");
    await dialog.type("10000001\nRivera, Ana");
    assert.equal(dialog.disabled("Next"), false);
    assert.match(dialog.text(), /Parsed input2 runs/u);
  });

  it("splits clear Search identifiers and keeps compound names intact", async () => {
    const dialog = await open("person-lookup");
    const mail = ["one", "two"].map(name => `${name}@example.test`);
    for (const separator of ["\t", ",", ";", "\n"]) {
      for (const pair of [["10000001", "10000002"], mail, ["10000001", mail[0]]]) {
        await dialog.type(pair.join(separator));
        assert.match(dialog.text(), /Parsed input2 runs/u);
        assert.equal(dialog.disabled("Next"), false);
      }
    }
    for (const person of ["O’Neil-Santos, José, Jr.", "De la Cruz Jr., María", "D'Angelo, Anne Marie", "Van der Meer",
      "First\u00a0Sample", "Test‑Family, Given, V", "Sample, First, Ph.D.", "Lee, Ana, Jones"]) {
      await dialog.type(person);
      assert.match(dialog.text(), /Parsed input1 run/u);
      assert.equal(dialog.disabled("Next"), false);
    }
    for (const row of ["10000002\tRivera", "10000002, 12", mail[0] + ", Rivera", "First Person,\tSecond Person"]) {
      await dialog.type("10000001\n" + row);
      const id = dialog.typedInput().getAttribute("aria-describedby");
      assert.equal(document.getElementById(id ?? "")?.textContent, "Check row 2");
      assert.equal(dialog.disabled("Next"), true);
    }
  });

  it("keeps each good entry removable beside a doubtful third line", async () => {
    const dialog = await open("person-lookup");
    await dialog.type("10000001,10000002\n\n10000003, Wrong");
    assert.match(dialog.text(), /Parsed input3 entries/u);
    assert.equal(document.querySelector('[role="alert"]')?.textContent, "Check row 3");
    assert.equal(dialog.disabled("Next"), true);
    const rows = [...document.querySelectorAll('[aria-label="Parsed input"] .ds-run-row')];
    assert.deepEqual(rows.map(row => row.textContent?.includes("Not valid")), [false, false, true]);
    await dialog.press("Remove 10000001");
    assert.match(dialog.text(), /Parsed input2 entries/u);
    assert.equal(dialog.typedInput().value, "10000002;10000003, Wrong");
    assert.equal(dialog.disabled("Next"), true);
    await dialog.type(";;;");
    assert.doesNotMatch(dialog.text(), RAW);
    assert.equal(dialog.disabled("Next"), true);
  });

  it("shows the semicolon separator by example in Person Lookup", async () => {
    const dialog = await open("person-lookup");
    const box = dialog.typedInput();
    assert.doesNotMatch(dialog.text(), /commas|new lines/u);
    assert.match(box.placeholder, /\d; /u);
    assert.doesNotMatch(box.placeholder, /,\s?\d{5,}/u);
  });

  it.each([
    ["separations", "Separate Kuali IDs with semicolons"],
    ["work-study", "Separate Employee IDs with semicolons"],
  ])("uses entry guidance without a sample ID in %s", async (id, placeholder) => {
    const dialog = await open(id);
    const box = dialog.typedInput();
    assert.equal(box.placeholder, placeholder);
    assert.equal(box.value, "");
    assert.doesNotMatch(dialog.text(), /commas|new lines/u, id);
  });

  it("labels each list by what it takes and accepts both separators", async () => {
    const lists: Array<[string, boolean, string, string]> = [
      ["person-lookup", false, "Employee IDs or names", "10000001"],
      ["person-lookup", true, "Name, DOB and SSN", "Lee, Jordan, x, 123-45-6789"],
      ["separations", false, "Kuali ID", "4502"],
      ["work-study", false, "Employee IDs", "10000001"],
    ];
    for (const [id, match, label, one] of lists) {
      for (const separator of ["; ", "\n"]) {
        const dialog = await open(id);
        if (match) await pickMatch();
        assert.equal(dialog.typedInput().getAttribute("aria-label"), label);
        assert.notEqual(dialog.typedInput().placeholder, "", `${id} placeholder`);
        assert.equal(dialog.text().includes(`${label}.`), false, `${id} has no sentence above the field`);
        const second = one === "4502" ? "4510" : one === "10000001" ? "10000002" : "Kim, Alex, 01/01/2000, x";
        await dialog.type(`${one}${separator}${second}`);
        assert.match(dialog.text(), /Parsed input2 runs/u, `${id} ${JSON.stringify(separator)}`);
        await h.cleanup();
      }
    }
  });
});

describe("Separations and Work-Study entries", () => {
  const parsedRows = () => [...document.querySelectorAll('[aria-label="Parsed input"] .ds-nums')];

  it("marks only the invalid Work-Study entry and clears the editor error on removal", async () => {
    const dialog = await open("work-study");
    await dialog.type("10000001, 10000; 10000002\n10000001");
    assert.deepEqual(parsedRows().map(row => row.classList.contains("text-ui-danger")), [false, true, false, false]);
    assert.equal(dialog.disabled("Next"), true);
    await dialog.press("Remove 10000");
    const box = dialog.typedInput();
    assert.equal(document.activeElement === box, true);
    assert.equal(box.getAttribute("aria-invalid"), null);
    assert.equal(box.getAttribute("aria-describedby"), null);
    assert.deepEqual(parsedRows().map(row => row.textContent), ["10000001", "10000002"]);
    assert.equal(dialog.disabled("Next"), false);
    await dialog.type("1000000");
    await dialog.type("10000001");
    assert.equal(box.getAttribute("aria-invalid"), null);
    assert.equal(box.getAttribute("aria-describedby"), null);
    assert.equal(dialog.disabled("Next"), false);
  });

  it("drops a repeated Separations ID as Person Lookup does", async () => {
    const dialog = await open("separations");
    await dialog.type("1234567; 1234567; 7654321");
    assert.match(dialog.text(), /Parsed input2 runs/u);
    assert.deepEqual(parsedRows().map(row => row.textContent), ["1234567", "7654321"]);
  });

  it("marks only the invalid Separations entry", async () => {
    const dialog = await open("separations");
    await dialog.type("1234567; abc; 7654321");
    assert.deepEqual(parsedRows().map(row => row.classList.contains("text-ui-danger")), [false, true, false]);
    const rows = [...document.querySelectorAll('[aria-label="Parsed input"] .ds-run-row')];
    assert.deepEqual(rows.map(row => (row.textContent ?? "").includes("Not valid")), [false, true, false], "the refused row says so in words, not colour alone");
  });

  it.each(["13/45/2026", "08/03/0020"])("puts the invalid Work-Study effective date %s on the date field", async (typed) => {
    const dialog = await open("work-study");
    await dialog.type("10812345");
    const date = document.body.querySelector<HTMLInputElement>('input[aria-label="Effective date"]');
    assert.ok(date);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(date, typed);
      date.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const alert = [...document.querySelectorAll('[role="alert"]')].find(node => node.closest(".ds-run-row")?.contains(date));
    assert.ok(alert, "the date row holds the error");
    assert.equal(alert.textContent, "Choose a valid effective date.");
    assert.equal(date.getAttribute("aria-describedby"), alert.id);
    assert.equal(date.getAttribute("aria-invalid"), "true");
    assert.doesNotMatch(dialog.text(), /Correct the marked entry/u);
    assert.deepEqual(parsedRows().map(row => row.classList.contains("text-ui-danger")), [false]);
    assert.equal(dialog.disabled("Next"), true);
  });

  it("shows an invalid Work-Study date on its field before any ID is typed", async () => {
    await open("work-study");
    const date = document.body.querySelector<HTMLInputElement>('input[aria-label="Effective date"]');
    assert.ok(date);
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(date, "13/45/2026"); date.dispatchEvent(new Event("input", { bubbles: true })); });
    const describedBy = date.getAttribute("aria-describedby");
    assert.ok(describedBy);
    assert.equal(document.getElementById(describedBy)?.textContent, "Choose a valid effective date.");
  });
});
