import { describe, expect, it } from "vitest";
import { buildApprovedOathSignerInput, OathSignatureInputSchema, OathSignatureCanonicalInput } from "../../../../src/models/workflows/oath-signature/input.js";
import { approvedOathRecord, OATH_APPROVAL } from "../../../support/fixtures/oath-signature.js";

describe("Oath Signature signer input", () => {
  it("admits independent Employee IDs without an invented date", () => {
    const input = OathSignatureInputSchema.parse({ emplId: "10000001" });
    expect(input).toEqual({ emplId: "10000001", source: { kind: "direct" } });
    expect(OathSignatureCanonicalInput.parse(input)).toEqual(input);
  });
  it("derives the child identity and date from one approved OCR record", () => {
    const input = buildApprovedOathSignerInput(OATH_APPROVAL, approvedOathRecord());
    expect(input).toMatchObject({ emplId: "10000001", expectedName: "Example, Alex", signatureDate: "2026-11-01", source: { kind: "approved-ocr" } });
    expect(OathSignatureCanonicalInput.parse(input)).toEqual(input);
  });
  it.each([
    { emplId: "10000002" }, { expectedName: "Other, Person" }, { signatureDate: "2026-11-02" },
  ])("refuses a child assertion different from approved fields: %j", change => {
    const input = buildApprovedOathSignerInput(OATH_APPROVAL, approvedOathRecord());
    expect(OathSignatureInputSchema.safeParse({ ...input, ...change }).success).toBe(false);
  });
  it("refuses discarded, unresolved and invalid calendar records", () => {
    expect(() => buildApprovedOathSignerInput(OATH_APPROVAL, { ...approvedOathRecord(), discarded: true })).toThrow();
    const record = approvedOathRecord();
    const invalidDate = { ...record, fields: { ...record.fields, answers: record.fields.answers.map(answer =>
      answer.path === "signatureDate" && answer.state === "read" ? { ...answer, value: "2026-02-30" } : answer) } };
    expect(() => buildApprovedOathSignerInput(OATH_APPROVAL, invalidDate)).toThrow();
  });
  it.each(["missing", "false", "absent", "unreadable", "duplicate"] as const)("refuses %s employee signature evidence through both input paths", state => {
    const record = approvedOathRecord();
    const input = buildApprovedOathSignerInput(OATH_APPROVAL, record);
    const answers = record.fields.answers.flatMap(answer => {
      if (answer.path !== "employeeSigned") return [answer];
      if (state === "missing") return [];
      if (state === "duplicate") return [answer, answer];
      if (state === "absent") return [{ state: "absent" as const, path: answer.path, reason: "blank" as const }];
      if (state === "unreadable") return [{ state: "unreadable" as const, path: answer.path, raw: "?", reason: "unclear", confidence: 0 }];
      return answer.state === "read" ? [{ ...answer, raw: "no", value: false }] : [answer];
    });
    const changed = { ...record, fields: { ...record.fields, answers } };
    expect(() => buildApprovedOathSignerInput(OATH_APPROVAL, changed)).toThrow();
    expect(OathSignatureInputSchema.safeParse({ ...input, record: changed }).success).toBe(false);
    expect(() => OathSignatureCanonicalInput.parse({ ...input, record: changed })).toThrow();
  });
  it("admits an employee signature without an officer signature or a supplied date", () => {
    const record = approvedOathRecord();
    const answers = record.fields.answers.map(answer => answer.path === "signatureDate"
      ? { state: "absent" as const, path: answer.path, reason: "blank" as const }
      : answer.path === "officerSigned" && answer.state === "read" ? { ...answer, raw: "no", value: false } : answer);
    const input = buildApprovedOathSignerInput(OATH_APPROVAL, { ...record, fields: { ...record.fields, answers } });
    expect(input.signatureDate).toBeUndefined();
    expect(OathSignatureCanonicalInput.parse(input)).toEqual(input);
  });
  it("refuses the legacy force-verified bypass", () => {
    expect(OathSignatureInputSchema.safeParse({ emplId: "10000001", forceCrmVerified: true }).success).toBe(false);
  });
});
