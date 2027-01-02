import assert from "node:assert/strict";
import type { Page } from "playwright";
import { ConfigSchema } from "../../../src/models/config/schema.js";

type InquiryState = { values: Map<string, string>; form: string; url: string; attached?: string; categoryClears?: string };

const read = (state: InquiryState, name: string) => Promise.resolve(state.values.get(name) ?? "");

function choose(state: InquiryState, label: string, value: string) {
  state.values.set(label, value);
  if (label === "Category" && state.categoryClears !== undefined) state.values.set(state.categoryClears, "");
  return Promise.resolve();
}

function search(state: InquiryState, label: string) {
  let typed = "";
  const option = { innerText: () => Promise.resolve(typed), click: () => choose(state, label, typed) };
  return {
    fill: (value: string) => {
      typed = value;
      return Promise.resolve();
    },
    locator: () => ({ filter: () => option }),
  };
}

function combobox(state: InquiryState, name: string) {
  return name.startsWith("Select ")
    ? search(state, name.slice("Select ".length, -1))
    : { locator: () => ({ click: () => Promise.resolve(), innerText: () => read(state, name.slice(0, -1)) }) };
}

function textbox(state: InquiryState, name: string) {
  return {
    fill: (value: string) => {
      state.values.set(name, value);
      return Promise.resolve();
    },
    inputValue: () => read(state, name),
  };
}

function fileInput(state: InquiryState) {
  return { count: async () => 1, async setInputFiles(file: { name: string; mimeType: string; buffer: Buffer }) {
    assert.equal(file.mimeType, "application/pdf");
    assert.equal(file.buffer.subarray(0, 4).toString(), "%PDF");
    state.attached = file.name;
  } };
}

function submitButton(state: InquiryState, name: string, onSubmit: (() => void) | undefined, leavesForm: boolean) {
  return { async click() {
    assert.equal(name, "Submit");
    assert.ok(state.attached);
    assert.ok(onSubmit);
    onSubmit();
    if (leavesForm) state.url = new URL("?id=ticket", state.form).href;
  } };
}

export function inquiryPage(categoryClears?: string, onSubmit?: () => void, leavesForm = true) {
  const form = ConfigSchema.shape.urls.parse(undefined).servicenow.prod.entry;
  const state: InquiryState = { values: new Map(), form, url: form, ...(categoryClears === undefined ? {} : { categoryClears }) };
  const page = {
    locator(selector: string) {
      assert.equal(selector, 'input[type="file"]');
      return fileInput(state);
    },
    getByText(name: string, options: { exact: boolean }) {
      assert.equal(options.exact, true);
      return { count: async () => Number(state.attached === name), waitFor: async () => assert.equal(state.attached, name), textContent: async () => state.attached };
    },
    url: () => state.url,
    async waitForURL(left: (url: URL) => boolean) {
      if (!left(new URL(state.url))) throw new Error("The inquiry form stayed open.");
    },
    title: () => Promise.resolve("HR General Inquiry"),
    getByRole: (role: string, { name }: { name: string }) => role === "button" ? submitButton(state, name, onSubmit, leavesForm)
      : role === "combobox" ? combobox(state, name) : textbox(state, name),
  } as unknown as Page;
  return { page, values: state.values };
}
