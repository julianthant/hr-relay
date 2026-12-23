import assert from "node:assert/strict";
import { it } from "vitest";
import { chatNotice, noticeWords } from "../../../../src/dashboard/surfaces/shell/assistant-notices-model.js";
import { ASSISTANT_FAILURES } from "../../../../src/models/dashboard/assistant.js";

type Served = Parameters<typeof chatNotice>[0];
const failure = (code: keyof typeof ASSISTANT_FAILURES) => ({ id: "e", role: "assistant", text: ASSISTANT_FAILURES[code], code });
const served = (state: object = {}, more: object = {}) => ({ state: { draft: "", messages: [], turn: { state: "idle" }, ...state }, canCompose: true, accountAvailable: true,
  accountAction: undefined, accountNotice: "", accountRetry() {}, onAction() {}, ...more }) as unknown as Served;
const SIGNED_OUT = { accountAvailable: false, canCompose: false, accountAction: "sign-in", accountNotice: "Connect ChatGPT to use the assistant." };
const context = { historyNotice: undefined, error: null, onOpenSettings() {}, onRetryHistory() {} };
const words = (view: ReturnType<typeof chatNotice>) => view && [view.title, view.detail, view.action?.label];

it.each([
  { name: "nothing", state: {}, more: {}, extra: {}, shown: undefined },
  { name: "a signed-out account before everything else", state: { turn: { state: "unknown" } }, more: SIGNED_OUT, extra: { historyNotice: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED },
    shown: ["Connect ChatGPT to use the assistant", undefined, "Sign in"] },
  { name: "an unclear outcome before the saved chat", state: { turn: { state: "unknown" } }, more: {}, extra: { historyNotice: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED },
    shown: ["It is unclear whether this finished", "Check before asking again.", undefined] },
  { name: "a chat that is not saved while sending works", state: {}, more: {}, extra: { historyNotice: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED }, shown: ["Chat not saved", undefined, undefined] },
  { name: "a chat that is not saved while sending is off", state: {}, more: { canCompose: false }, extra: { historyNotice: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED },
    shown: ["Chat not saved", "Sending is paused.", undefined] },
  { name: "history that did not load", state: {}, more: {}, extra: { historyNotice: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE }, shown: ["Could not load chat history", undefined, "Retry"] },
  { name: "used-up messages", state: { messages: [failure("ASSISTANT_USAGE_LIMIT")] }, more: {}, extra: {}, shown: ["Your ChatGPT messages are used up for now", undefined, undefined] },
  { name: "a model that is not available", state: { messages: [failure("ASSISTANT_MODEL_UNAVAILABLE")] }, more: {}, extra: {},
    shown: ["That model is not available on your ChatGPT account", "Pick another model.", undefined] },
  { name: "a failed reply that can be retried", state: { draft: "Hello", turn: { state: "failed", prompt: "Hello" } }, more: {}, extra: {}, shown: ["Reply unavailable", undefined, "Retry"] },
  { name: "a failed reply after the text changed", state: { draft: "Other", turn: { state: "failed", prompt: "Hello" } }, more: {}, extra: {}, shown: ["Reply unavailable", undefined, undefined] },
])("shows one card for $name", ({ state, more, extra, shown }) => {
  assert.deepEqual(words(chatNotice(served(state, more), { ...context, ...extra })), shown);
});

it("drops an earlier failure once a reply follows it", () => {
  const messages = [failure("ASSISTANT_RESPONSE_FAILED"), { id: "a", role: "assistant", text: "Here it is." }];
  assert.equal(chatNotice(served({ messages }), context), undefined);
});

it("keeps an abbreviation or a file name inside the first line whole", () => {
  assert.deepEqual(noticeWords("notes.zip cannot be read. Attach a PDF."), { title: "notes.zip cannot be read", detail: "Attach a PDF." });
  assert.deepEqual(noticeWords("ChatGPT is limiting requests. Try again later."), { title: "ChatGPT is limiting requests" });
});
