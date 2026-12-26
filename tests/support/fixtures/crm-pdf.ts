import { readFileSync } from "node:fs";

const sample = readFileSync("tests/support/fixtures/documents/synthetic-sample.pdf", "ascii");

export function crmPdf(label: string) {
  const marker = "SYNTHETIC TEST DOCUMENT";
  if (label.length > marker.length || !/^[a-z0-9 ]+$/iu.test(label)) throw new Error("Invalid synthetic PDF label");
  return Buffer.from(sample.replace(marker, label.padEnd(marker.length)), "ascii");
}

export function damagedCrmPdf() {
  return Buffer.from(crmPdf("damaged").toString("ascii").replace("/Kids [3 0 R]", "/Kids [9 0 R]"));
}
