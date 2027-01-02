import assert from "node:assert/strict";
import type { Page } from "playwright";
import { ConfigSchema } from "../../../src/models/config/schema.js";

export function inquiryPage(categoryClears?: string, onSubmit?: () => void, leavesForm = true) {
  const values = new Map<string, string>();
  const read = (name: string) => Promise.resolve(values.get(name) ?? "");
  const choose = (label: string, value: string) => {
    values.set(label, value);
    if (label === "Category" && categoryClears !== undefined) values.set(categoryClears, "");
    return Promise.resolve();
  };
  const search = (label: string) => {
    let typed = "";
    const option = { innerText: () => Promise.resolve(typed), click: () => choose(label, typed) };
    return {
      fill: (value: string) => {
        typed = value;
        return Promise.resolve();
      },
      locator: () => ({ filter: () => option }),
    };
  };
  const combobox = (name: string) => name.startsWith("Select ")
    ? search(name.slice("Select ".length, -1))
    : { locator: () => ({ click: () => Promise.resolve(), innerText: () => read(name.slice(0, -1)) }) };
  const textbox = (name: string) => ({
    fill: (value: string) => {
      values.set(name, value);
      return Promise.resolve();
    },
    inputValue: () => read(name),
  });
  let attached: string | undefined;
  const form = ConfigSchema.shape.urls.parse(undefined).servicenow.prod.entry;
  let url = form;
  const page = {
    locator(selector: string) {
      assert.equal(selector, 'input[type="file"]');
      return { count: async () => 1, async setInputFiles(file: { name: string; mimeType: string; buffer: Buffer }) {
        assert.equal(file.mimeType, "application/pdf");
        assert.equal(file.buffer.subarray(0, 4).toString(), "%PDF");
        attached = file.name;
      } };
    },
    getByText(name: string, options: { exact: boolean }) {
      assert.equal(options.exact, true);
      return { count: async () => Number(attached === name), waitFor: async () => assert.equal(attached, name), textContent: async () => attached };
    },
    url: () => url,
    async waitForURL(left: (url: URL) => boolean) {
      if (!left(new URL(url))) throw new Error("The inquiry form stayed open.");
    },
    title: () => Promise.resolve("HR General Inquiry"),
    getByRole: (role: string, { name }: { name: string }) => role === "button"
      ? { async click() {
        assert.equal(name, "Submit");
        assert.ok(attached);
        assert.ok(onSubmit);
        onSubmit();
        if (leavesForm) url = new URL("?id=ticket", form).href;
      } } : role === "combobox" ? combobox(name) : textbox(name),
  } as unknown as Page;
  return { page, values };
}
