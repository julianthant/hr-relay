import { expect, it } from "vitest";
import { ConfigSchema } from "../../../../../src/models/config/schema.js";
import { inquiryRoute } from "../../../../../src/backend/systems/servicenow/driver/ui-registry.js";

it("accepts only the reviewed inquiry origin, path and unambiguous catalog item", () => {
  const entry = new URL(ConfigSchema.shape.urls.parse(undefined).servicenow.prod.entry);
  expect(inquiryRoute(entry.href)).toBe(true);
  expect(inquiryRoute("invalid")).toBe(false);
  expect(inquiryRoute(entry.href + "&sys_id=other")).toBe(false);
  const changed = new URL(entry);
  changed.searchParams.set("sys_id", "other");
  expect(inquiryRoute(changed.href)).toBe(false);
  expect(inquiryRoute(new URL("/other" + entry.search, entry).href)).toBe(false);
  entry.hostname = "example.invalid";
  expect(inquiryRoute(entry.href)).toBe(false);
});
