import { URL } from "node:url";
import { readFileSync } from "node:fs";

export function crmPdf(label: string) {
  const sample = readFileSync(new URL("./documents/synthetic-sample.pdf", import.meta.url), "ascii");
  const marker = "SYNTHETIC TEST DOCUMENT";
  if (label.length > marker.length || !/^[a-z0-9 ]+$/iu.test(label)) throw new Error("Invalid synthetic PDF label");
  return Buffer.from(sample.replace(marker, label.padEnd(marker.length)), "ascii");
}

export function damagedCrmPdf() {
  return Buffer.from(crmPdf("damaged").toString("ascii").replace("/Kids [3 0 R]", "/Kids [9 0 R]"));
}
