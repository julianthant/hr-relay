// @vitest-environment jsdom
import type { RecordReviewProps } from "../../../../../src/dashboard/surfaces/run-detail/review/review-record-model.js";
import { mockReviewProps } from "../../../../support/fixtures/dashboard/workflow-mocks/workflow-review-model.js";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe,expect,it,onTestFinished,vi } from "vitest";
import { stubEditorGlobals } from "../../../../support/helpers/dashboard/ocr-review-editor-world.js";
import { approveMockRun,initialMockDraft,mockRunsForDraft } from "../../../../support/fixtures/dashboard/workflow-mocks/workflow-mock-model.js";
import { RecordReview } from "../../../../../src/dashboard/surfaces/run-detail/review/review.js";

const preparation = (id: "emergency-contact" | "onbase" | "oath-upload") => mockRunsForDraft(id, { ...initialMockDraft(id), files: [{ name: "fictional.pdf", size: 1024, digest: "fixture" }] }, 1);
async function mountReview(view: RecordReviewProps) {
  stubEditorGlobals();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  await act(async () => root.render(createElement(RecordReview, view)));
  return { host, render: (next: RecordReviewProps) => act(() => root.render(createElement(RecordReview, next))) };
}

describe("complete workflow presentation mocks", () => {
  it("renders an empty OCR result without an editor or enabled approval", () => {
    const runs = preparation("onbase"), source = { ...runs[1], records: [] };
    expect(() => approveMockRun([runs[0], source], source.id)).toThrow("MOCK_APPROVAL_NO_RECORDS");
    const markup = renderToStaticMarkup(createElement(RecordReview, mockReviewProps({ run: source, onChange: () => {}, onApprove: () => {}, onDiscard: () => {}, onRestore: () => {} })));
    expect(markup).toContain("No records extracted");
    expect(markup).toContain("<svg");
    expect(markup).toContain("disabled");
    expect(markup).not.toContain("<input");
    expect(markup).not.toContain("Add record");
  });
});

it("never offers Add record: new records come from running another session", () => {
  const props: RecordReviewProps = { runId: "synthetic-empty", subject: "Synthetic document", cards: [],
    approval: { selectedCount: 0 }, readOnly: false, discarded: false, actions: { onApprove: () => {}, onDiscard: () => {} } };
  const markup = renderToStaticMarkup(createElement(RecordReview, props));
  expect(markup).toContain("No records extracted"); expect(markup).toContain("Approve records"); expect(markup).toContain("Discard");
  expect(markup).not.toContain("Add record");
});

it("keeps an unknown boolean distinct from an observed No in editable and read-only records", () => {
  const view: RecordReviewProps = { runId: "synthetic-run", subject: "Synthetic document", readOnly: false, discarded: false, approval: { selectedCount: 0 },
    cards: [{ name: "Example, Avery", pages: [], record: { id: "synthetic-record", page: 1, kind: "oath", selected: false, warnings: [],
      fields: [{ key: "employeeSigned", label: "Employee signed", kind: "boolean", value: "" }] } }] };
  const editable = renderToStaticMarkup(createElement(RecordReview, view));
  expect(editable).toContain('aria-checked="mixed"');
  const readOnly = renderToStaticMarkup(createElement(RecordReview, { ...view, readOnly: true }));
  expect(readOnly).not.toContain('>No<');
  expect(readOnly).toContain('—');
});

it("keeps the include box on a settled card, checked and not editable, and marks only approved cards settled", () => {
  const view: RecordReviewProps = { runId: "synthetic-run", subject: "Synthetic document", readOnly: true, discarded: false, approval: { selectedCount: 1 },
    cards: [{ name: "Example, Avery", pages: [], record: { id: "synthetic-record", page: 1, kind: "oath", selected: true, warnings: [], fields: [] } }] };
  const approved = renderToStaticMarkup(createElement(RecordReview, view));
  expect(approved).toContain("data-settled");
  expect(approved).toMatch(/role="checkbox"[^>]*aria-checked="true"[^>]*disabled|role="checkbox"[^>]*disabled[^>]*aria-checked="true"/u);
  const discarded = renderToStaticMarkup(createElement(RecordReview, { ...view, discarded: true }));
  expect(discarded).not.toContain("data-settled");
});

it.each([[true, ">Selected<"], [false, ">Not selected<"]] as const)("shows selection %s as text while an address repair is unfinished", (selected, text) => {
  const view: RecordReviewProps = { runId: "synthetic-run", subject: "Synthetic document", readOnly: false, discarded: false, actionsDisabled: true,
    approval: { selectedCount: 1 }, cards: [{ name: "Example, Avery", pages: [], selectionHeld: true, record: { id: "synthetic-record", page: 1, kind: "emergency-contact", selected, warnings: [], fields: [] } }] };
  const markup = renderToStaticMarkup(createElement(RecordReview, view));
  expect(markup).toContain(text);
  const described = /data-ocr-review-heading="true" aria-describedby="([^"]+)"/u.exec(markup)?.[1];
  expect(markup).toContain(`Record 1 · <span id="${String(described)}"${text}/span>`);
  expect(markup).not.toContain('role="checkbox"');
});

it("marks an unconfirmed card and identifies each blocking record beside the disabled Approve", async () => {
  const view: RecordReviewProps = { runId: "synthetic-run", subject: "Synthetic document", readOnly: false, discarded: false, approval: { selectedCount: 0, error: "Resolve the selected records before approval." },
    actions: { onApprove: () => {} },
    cards: [{ name: "Example, Avery", pages: [], record: { id: "synthetic-record", page: 3, kind: "emergency-contact", selected: true, warnings: [],
      unconfirmed: "No UCPath match", blockers: ["No UCPath match"], fields: [] } }] };
  const markup = renderToStaticMarkup(createElement(RecordReview, view));
  expect(markup).not.toContain(">Unconfirmed<");
  expect(markup).toContain("Identity not confirmed: No UCPath match");
  expect(markup).toContain(">Record 1</p>");
  expect(markup).toContain("Record 1 needs review");
  expect(markup).not.toContain("Page 3 · Example, Avery");
  const { host, render } = await mountReview(view);
  const approve = [...host.querySelectorAll("button")].find(button => button.textContent === "Approve records");
  const link = host.querySelector<HTMLButtonElement>('[aria-label="Blocking records"] button');
  const heading = host.querySelector<HTMLElement>("[data-ocr-review-heading]");
  expect(approve?.disabled).toBe(true);
  expect(link?.textContent).toBe("Record 1 needs review");
  heading?.blur();
  expect(document.activeElement).toBe(document.body);
  act(() => link?.click());
  expect(document.activeElement).toBe(heading);
  document.dispatchEvent(new Event("pointerdown"));
  await render({ ...view, cards: view.cards.map(card => ({ ...card, selectionHeld: true })) });
  const held = host.querySelector<HTMLElement>("[data-ocr-review-heading]");
  expect(document.activeElement).toBe(held);
  expect(held?.dataset.quietFocus).toBe("");
  held?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await render(view);
  expect(document.activeElement).toBe(host.querySelector("[data-ocr-review-heading]"));
  expect(document.activeElement?.hasAttribute("data-quiet-focus")).toBe(false);
});

it.each([
  { kind: "text", field: { kind: undefined }, readOnly: false },
  { kind: "yes or no", field: { kind: "boolean" }, readOnly: false },
  { kind: "read-only", field: { readOnly: true }, readOnly: false },
  { kind: "settled", field: { kind: undefined }, readOnly: true },
] as const)("says what is wrong at a $kind field and counts it under the name", ({ field, readOnly }) => {
  const view: RecordReviewProps = { runId: "synthetic-run", subject: "Synthetic document", readOnly, discarded: false, approval: { selectedCount: 1 },
    cards: [{ name: "Example, Avery", pages: [], record: { id: "synthetic-record", page: 1, kind: "emergency-contact", selected: true, warnings: ["Operator-added record"],
      fields: [{ key: "contact.cellPhone", label: "Cell Phone", value: "", problem: "Illegible", ...field }] } }] };
  const markup = renderToStaticMarkup(createElement(RecordReview, view));
  expect(markup).toContain(">Illegible</span>");
  expect(markup).toContain("1 field to check");
  expect(markup).toContain("Operator-added record");
});
