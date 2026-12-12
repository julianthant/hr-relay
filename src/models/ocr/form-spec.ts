import { CANONICAL_FIELDS, type CanonicalFieldId } from "../fields/registry.js";
import type { OcrPageKind, OcrFieldSpec, OcrFormSpec } from "./form-registry.js";

export function field(
  path: string,
  prompt: string,
  canonicalFieldId: CanonicalFieldId | null,
  options: { localKind?: "boolean" | "text"; mandatory?: boolean; on?: readonly OcrPageKind[] } = {},
): OcrFieldSpec {
  return {
    path,
    prompt,
    canonicalFieldId,
    localKind: canonicalFieldId === null ? options.localKind ?? "text" : null,
    mandatory: options.mandatory ?? false,
    onPageKinds: options.on === undefined ? null : [...options.on],
  };
}

export const OATH: OcrFormSpec = {
  formType: "oath",
  lookup: "person-lookup",
  pageKinds: ["oath"],
  title: "Oath / Patent Policy signature roster",
  description:
    "A UC State Oath of Allegiance / Patent Policy form (UPAY 585 or UPAY 586) — ONE person per "
    + "page. The employee's name is written at the top; the oath itself is pre-printed boilerplate "
    + "and carries no data. The lower block records who administered the oath and when.",
  extractionNotes: [
    "The EMPLOYEE ID box is very often BLANK on a real oath — that is `blank`, and it is normal, "
      + "not a reading failure. Do not fill it from the DEPARTMENT number printed beside it.",
    "When an employee id IS present it is exactly eight digits beginning `10`. Copy every digit and "
      + "do NOT drop the leading `10`. Check the top margin and any handwritten note outside the "
      + "printed box before reporting it absent.",
    "A signed-but-unwitnessed oath is a real and common state: the employee has signed, while the "
      + "date, the authorized official's signature, the title and the county are all still blank. "
      + "Report each of those as `blank`. Do NOT infer that the oath was administered.",
    "Transcribe a handwritten name letter by letter; read it aloud to yourself. Faint or awkward "
      + "writing is still `read` — `illegible` means you genuinely cannot make it out, and `blank` "
      + "means there is no writing at all.",
  ],
  fields: [
    field("printedName", "The employee's name from the EMPLOYEE'S NAME box at the top, exactly as written (usually `Last, First, Middle`).", "fullName", { mandatory: true }),
    field("employeeId", "The EMPLOYEE ID box under the name. Frequently blank on a real form.", "eid"),
    field("signatureDate", "The date beside `Taken and subscribed before me on`, exactly as written — `11/3/21` and `4-23-26` are both normal. Blank when the oath has not been administered yet.", "signatureDate"),
    field("employeeSigned", "Whether the `Signature of Officer or Employee` line holds any writing or scribble. An empty line is `no`, not absent.", null, { localKind: "boolean", mandatory: true }),
    field("officerSigned", "Whether the `Signature of Authorized Official` line is filled. Commonly empty on a form the employee signed but nobody has witnessed.", null, { localKind: "boolean", mandatory: true }),
  ],
};

export const I9: OcrFormSpec = {
  formType: "i9",
  lookup: "i9-lookup",
  pageKinds: ["i9-section1", "i9-section2"],
  title: "Form I-9 employment eligibility verification",
  description:
    "A USCIS Form I-9. Only two of a packet's nine pages carry data, and a scanned stack carries "
    + "them LOOSE: a Section 1 (Employee Information and Attestation — the employee's own name, "
    + "date of birth and U.S. Social Security Number) or a Section 2 (Employer Review and "
    + "Verification — the employee's name re-written at the top, the documents examined under "
    + "Lists A/B/C, and the first day of employment). ONE person per page; the two sections of one "
    + "person are usually NOT adjacent. Classify which section this page is, then read it.",
  extractionNotes: [
    "These values search a real HR system, and a single wrong DIGIT does not produce a wrong "
      + "answer — it produces NO answer, which is indistinguishable from `this person does not work "
      + "here`. A guess is therefore WORSE than an admission. For the SSN and the date of birth: "
      + "transcribe ONLY digits you can actually SEE; if ANY digit is smudged, cut off, overwritten "
      + "or ambiguous, report the WHOLE field `illegible`. An `illegible` costs the operator one "
      + "manual check; a wrong digit silently reports a real employee as a stranger.",
    "Handwritten digits in boxed fields are commonly confused: 0/6, 9/4, 8/9, 1/7, 3/5. If you are "
      + "choosing between two digits, you are NOT confident — that field is `illegible`.",
    "Transcribe the WHOLE name: do not drop a trailing letter (`Kimi` is not `Kim`) and do not drop "
      + "a compound surname (`Torres Perez` is not `Perez`). On a Section 2 page the employee's name "
      + "is the `Employee Last Name, First Name and Middle Initial from Section 1` line at the TOP — "
      + "NEVER the employer or authorized representative's own name from the Certification block.",
    "On a Section 2 page the Document Number under LIST C is the employee's SSN ONLY when the List "
      + "C document's title mentions Social Security. Any other List C document (a birth "
      + "certificate, for example) is NOT an SSN — report `ssn` as `not-on-form` on such a page. "
      + "When the employer used a LIST A document and the List C column is entirely empty — the "
      + "common case on the real scans — report `ssn` as `blank`: the box exists and holds nothing.",
    "Do NOT confuse the date of birth with the employee's signature date or with the first day of "
      + "employment — they sit near each other and all three are handwritten dates.",
  ],
  fields: [
    field("lastName", "The employee's LAST name (family name) as THIS page writes it. Section 1: the `Last Name (Family Name)` box. Section 2: the employee-name line at the top of the sheet.", "lastName", { mandatory: true }),
    field("firstName", "The employee's FIRST name (given name), from the same per-section source as the last name.", "firstName", { mandatory: true }),
    field("middleInitial", "The employee's middle initial, from the same per-section source as the last name. A single letter; very often blank.", "middleInitial"),
    field("dateOfBirth", "Section 1's `Date of Birth (mm/dd/yyyy)` box, exactly as printed.", "dob", { on: ["i9-section1"] }),
    field("ssn", "The SSN THIS page carries. Section 1: the `U.S. Social Security Number` box; blank or masked is `blank`, never a partial number. Section 2: the List C Document Number, only when List C is a Social Security card.", "ssn"),
    field("hireDate", "Section 2's `The employee's first day of employment (mm/dd/yyyy)`, from the Certification block.", "hireDate", { on: ["i9-section2"] }),
  ],
};

function checkField(spec: OcrFormSpec, entry: OcrFieldSpec): void {
  if (entry.canonicalFieldId !== null && entry.localKind !== null) {
    throw new Error(`${spec.formType}.${entry.path} cannot be both canonical and form-local`);
  }
  if (entry.canonicalFieldId === null && entry.localKind === null) {
    throw new Error(`${spec.formType}.${entry.path} must declare a canonical field or a local kind`);
  }
  if (entry.canonicalFieldId !== null && CANONICAL_FIELDS[entry.canonicalFieldId] === undefined) {
    throw new Error(`${spec.formType}.${entry.path} names unknown canonical field ${entry.canonicalFieldId}`);
  }
  if (entry.onPageKinds !== null) {
    for (const kind of entry.onPageKinds) {
      if (!spec.pageKinds.includes(kind)) {
        throw new Error(`${spec.formType}.${entry.path} claims page kind ${kind}, which the form does not declare`);
      }
    }
    if (entry.onPageKinds.length === spec.pageKinds.length) {
      throw new Error(`${spec.formType}.${entry.path} lists every page kind; declare null instead`);
    }
  }
}

export function checkForm(spec: OcrFormSpec): void {
  const paths = spec.fields.map(({ path }) => path);
  if (new Set(paths).size !== paths.length) throw new Error(`${spec.formType} declares a field path twice`);
  if (new Set(spec.pageKinds).size !== spec.pageKinds.length) {
    throw new Error(`${spec.formType} declares a page kind twice`);
  }
  for (const kind of spec.pageKinds) {
    if (kind === "boilerplate" || kind === "unrelated" || kind === "blank") {
      throw new Error(`${spec.formType} claims the no-data page kind ${kind}`);
    }
  }
  for (const entry of spec.fields) checkField(spec, entry);
}
