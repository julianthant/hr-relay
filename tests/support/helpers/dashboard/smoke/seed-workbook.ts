import { expect, type Page } from "@playwright/test";
import { encodeEditableWorkbook, WorkbookImportResultSchema } from "../../../../../src/models/dashboard/workbooks.js";
import { importWorkbook } from "../../../../../src/rules/spreadsheets/workbook-io.js";

export async function seedWorkbook(page: Page, baseUrl: string, { name, csv, hasFormulas = false }: { readonly name: string; readonly csv: string; readonly hasFormulas?: boolean }): Promise<string> {
  const workbook = await importWorkbook(`${name}.csv`, new TextEncoder().encode(csv).buffer);
  const response = await page.request.post(`${baseUrl}/api/v1/workbooks/import`, {
    headers: { origin: baseUrl }, data: { workbook: encodeEditableWorkbook({ ...workbook, name, hasFormulas }) },
  });
  expect(response.status(), "seeded workbook import").toBe(201);
  return WorkbookImportResultSchema.parse(await response.json()).workbook.libraryId;
}
