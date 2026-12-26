// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { AssistantTranscript } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts.js";
import type { AssistantMessage } from "../../../../src/dashboard/surfaces/assistant/assistant-model.js";
import { AssistantReplyPartsSchema, AssistantSessionViewSchema } from "../../../../src/models/dashboard/assistant.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const RUN = "00000000-0000-4000-8000-000000000031";
const SESSIONS = new Map([[RUN, AssistantSessionViewSchema.parse({ runId: RUN, label: "Sample, Avery", workflow: "Person Lookup",
  target: { kind: "run", runId: RUN, day: "2026-01-05", section: "logs" } })]]);
const say = (text: string) => ({ kind: "text", runs: [{ kind: "plain", text }] });
const FILES = [{ id: "a", name: "contacts.xlsx" }, { id: "b", name: "scan.pdf" }, { id: "c", name: "notes" }];
const MESSAGES: AssistantMessage[] = [
  { id: "ask", role: "operator", text: "Look up Avery Sample.", at: "2026-01-05T18:00:00.000Z", attachments: FILES },
  { id: "reply", role: "assistant", text: "", at: "2026-01-05T18:00:42.000Z",
    parts: AssistantReplyPartsSchema.parse([say("I am looking them up."), { kind: "session", runId: RUN, label: "Sample, Avery", meta: "Person Lookup" }, say("Avery works in Housing.")]) },
];
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function draw(messages = MESSAGES, active = false) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null,
    createElement(AssistantTranscript, { messages, active, sessions: SESSIONS, currentOrigin: {} as never, onOpen() {} }))));
  return host;
}

it("shows every sent file as its own tile above the text, with its type when the name has one", async () => {
  const host = await draw();
  assert.deepEqual([...host.querySelectorAll<HTMLElement>(".hub-file")].map(file => [file.querySelector(".hub-file-name")?.textContent, file.querySelector(".hub-file-page")?.textContent]),
    [["contacts.xlsx", "XLSX"], ["scan.pdf", "PDF"], ["notes", ""]]);
  assert.equal(host.querySelector(".hub-sent")?.lastElementChild?.textContent, "Look up Avery Sample.");
  assert.ok(host.querySelector("time.hub-turn-time"));
});

it("shows a run as a link and the answer after it, without a time or a step list", async () => {
  const host = await draw();
  assert.equal(host.querySelector(".reply-list tbody a")?.textContent, "Sample, Avery");
  assert.ok([...host.querySelectorAll("p")].some(line => line.textContent === "Avery works in Housing."));
  assert.equal(host.querySelector("details") === null, true);
  assert.doesNotMatch(host.textContent ?? "", /Worked for/u);
});

it.each([
  { result: "Copied", write: async () => undefined },
  { result: "Could not copy", write: async () => { throw new Error("denied"); } },
])("copies the last answer and says: $result", async ({ result, write }) => {
  const writeText = vi.fn<(text: string) => Promise<undefined>>(write);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const host = await draw(), copy = host.querySelector<HTMLButtonElement>('[aria-label="Copy"]');
  assert.ok(copy);
  await act(async () => copy.click());
  assert.deepEqual(writeText.mock.calls, [["Avery works in Housing."]]);
  assert.equal(host.querySelector(".hub-reply-actions [role=status]")?.textContent, result);
});

it("offers no Copy while a reply is being prepared", async () => {
  assert.equal((await draw(MESSAGES, true)).querySelector('[aria-label="Copy"]') === null, true);
});

it("keeps a refused edit beside its request when the next turn arrives in the same read", async () => {
  const host = await draw([
    { id: "edit", role: "operator", text: "Change the date." },
    { id: "refused", role: "assistant", code: "ASSISTANT_VALUE_NEEDS_SOURCE", text: "Provide the exact value or a source for it." },
    { id: "next", role: "operator", text: "Show the totals." },
  ], true);
  assert.deepEqual([...host.querySelectorAll(".hub-message")].map(row => row.textContent),
    ["Change the date.", "Provide the exact value or a source for it.", "Show the totals."]);
});
