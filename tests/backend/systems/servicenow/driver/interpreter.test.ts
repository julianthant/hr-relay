import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createServicenowDriver } from "../../../../../src/backend/systems/servicenow/driver/interpreter.js";
import { ConfigSchema } from "../../../../../src/models/config/schema.js";
import { inquiryExample } from "../../../../../src/models/systems/servicenow/inquiry.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";

function inquiryPage(categoryClears?: string) {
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
  const page = {
    url: () => ConfigSchema.shape.urls.parse(undefined).servicenow.prod.entry,
    title: () => Promise.resolve("HR General Inquiry"),
    getByRole: (role: string, { name }: { name: string }) => role === "combobox" ? combobox(name) : textbox(name),
  } as unknown as Page;
  return { page, values };
}

function stage(page: Page) {
  const driver = createServicenowDriver(page, manualClock(new Date("2026-11-02T12:00:00Z")), () => undefined);
  driver.bindAttachment(inquiryExample, new Uint8Array(inquiryExample.document.bytes));
  return driver.stage(inquiryExample);
}

it("fills the inquiry and reads every value back", async () => {
  const { page, values } = inquiryPage();
  await expect(stage(page)).resolves.toBeUndefined();
  expect(Object.fromEntries(values)).toEqual({ Subject: "HDH New Hire Oaths",
    Description: "Please see attached oaths for employees hired under HDH.",
    Specifically: "Signing Ceremony (Oath)", Category: "Payroll" });
});

it.each(["Specifically", "Subject", "Description"])("refuses the inquiry when choosing Category clears %s", async field => {
  await expect(stage(inquiryPage(field).page)).rejects.toThrow("HR inquiry readback failed.");
});

it("refuses the inquiry when Category does not keep its value", async () => {
  await expect(stage(inquiryPage("Category").page)).rejects.toThrow("The chosen inquiry option did not persist.");
});
