import { testProcessImport } from "../../support/compiled-process.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { inspectTrackedFile, scanTrackedFiles } from "../../../scripts/verify/privacy.js";

const unknownEid = ["10", "823", "741"].join("");
const unknownSsn = ["783", "64", "9201"].join("-");
const removedNameFirst = "Nolara";
const removedNameLast = "Fenwicke";
const text = (value: string) => Buffer.from(value);

describe("public repository privacy check", () => {
  it("refuses private documents, environment and credential files, even inside fixtures", () => {
    for (const path of ["roster.csv", "staff.xlsx", "packet.pdf", "tests/support/fixtures/new.pdf", "tests/roster.tsv"]) {
      assert.deepEqual(inspectTrackedFile(path, text("")), [{ path, rule: "private-document" }]);
    }
    for (const path of [".env", ".env.local", ".env.example", "nested/.env.example"]) {
      assert.deepEqual(inspectTrackedFile(path, text("")), [{ path, rule: "environment-file" }]);
    }
    for (const path of ["credentials.json", "config/secrets.json", ".netrc", ".git-credentials", "config/test-data.local.json", "keys/operator.pem", ".aws/config", "tests/credentials/token.txt"]) {
      assert.deepEqual(inspectTrackedFile(path, text("")), [{ path, rule: "credential-file" }]);
    }
    assert.deepEqual(inspectTrackedFile(".local-private/note.txt", text("")), [{ path: ".local-private/note.txt", rule: "private-directory" }]);
  });

  it("allows only named binary fixtures", () => {
    for (const path of ["tests/support/fixtures/documents/synthetic-sample.pdf", "tests/support/fixtures/spreadsheet/color-filtered-roster.xlsx"]) {
      assert.deepEqual(inspectTrackedFile(path, readFileSync(new URL(`../../../${path}`, import.meta.url))), []);
      assert.deepEqual(inspectTrackedFile(path, Buffer.from([0, 1, 2])), [{ path, rule: "private-document" }]);
    }
  });

  it("requires the reviewed path and bytes of a PNG or WebP asset", () => {
    for (const path of ["docs/images/relay-dashboard.png", "src/dashboard/assets/ocr/detect-test-1.webp"]) {
      const asset = readFileSync(new URL(`../../../${path}`, import.meta.url));
      assert.deepEqual(inspectTrackedFile(path, asset), []);
      const other = path.replace("detect-test-1", "unreviewed").replace("relay-dashboard", "unreviewed");
      assert.deepEqual(inspectTrackedFile(other, asset), [{ path: other, rule: "unreviewed-raster" }]);
      assert.deepEqual(inspectTrackedFile(path, Buffer.concat([asset, text("changed")])), [{ path, rule: "unreviewed-raster" }]);
    }
    assert.deepEqual(inspectTrackedFile("note.webp", Buffer.from([0xd2, 0xc9, 0xc6, 0xc6, 0, 0, 0, 0, 0xd7, 0xc5, 0xc2, 0xd0])), [{ path: "note.webp", rule: "unsupported-text-encoding" }]);
  });

  it("checks embedded text in real images and image signatures followed by sensitive values", () => {
    const labeledEid = ["92", "823", "741"].join("");
    const credential = ["ghp_", "c".repeat(36)].join("");
    const payload = text(`\n'eid': '${labeledEid}'\nSSN: ${unknownSsn}\n${credential}\0`);
    for (const path of ["docs/images/relay-dashboard.png", "src/dashboard/assets/ocr/detect-test-1.webp"]) {
      const asset = readFileSync(new URL(`../../../${path}`, import.meta.url));
      for (const prefix of [asset, asset.subarray(0, path.endsWith(".png") ? 8 : 12)]) {
        assert.deepEqual(inspectTrackedFile(path, Buffer.concat([prefix, payload])), [
          { path, rule: "credential-value" }, { path, rule: "eid" }, { path, rule: "ssn" }, { path, rule: "unreviewed-raster" },
        ]);
      }
    }
  });

  it("blocks standalone credential data files while admitting similarly named source modules", () => {
    for (const path of ["credentials.txt", ".credentials", "config/secrets.ini", "config/.tokens", "auth.cfg", ".secrets.json", "credentials.xml"]) {
      assert.deepEqual(inspectTrackedFile(path, text("")), [{ path, rule: "credential-file" }]);
    }
    for (const path of ["src/auth.ts", "src/secrets.ts", "src/credentials.ts", "docs/auth.md", "src/credential-store.ts"]) {
      assert.deepEqual(inspectTrackedFile(path, text("")), []);
    }
  });

  it("treats an npmrc as a credential file", () => {
    assert.deepEqual(inspectTrackedFile(".npmrc", text("")), [{ path: ".npmrc", rule: "credential-file" }]);
    assert.deepEqual(inspectTrackedFile(".npmrc", text("changed")), [{ path: ".npmrc", rule: "credential-file" }]);
  });

  it("detects employee ID labels, bare UCPath IDs and both SSN forms", () => {
    for (const label of ["EID", "employeeId", "employee_id", "employee ID", "Empl ID", "emplid", "Person ID"]) {
      assert.deepEqual(inspectTrackedFile("note.txt", text(`${label}: '${unknownEid}'`)), [{ path: "note.txt", rule: "eid" }]);
    }
    assert.deepEqual(inspectTrackedFile("note.txt", text(unknownEid)), [{ path: "note.txt", rule: "eid" }]);
    for (const value of [unknownSsn, `ssn: "${unknownSsn.replaceAll("-", "")}"`, `Social Security Number: ${unknownSsn.replaceAll("-", "")}`]) {
      assert.deepEqual(inspectTrackedFile("note.txt", text(value)), [{ path: "note.txt", rule: "ssn" }]);
    }
  });

  it("rejects account, subject and deployment data without including matched values", () => {
    const cases = [
      ["account-email", ["employee", "@mail.vendor.com"].join("")],
      ["account-email", ["Send the report to employee", "@mail.vendor.com."].join("")],
      ["subject-name", ["Employee name: Alina", " Martin"].join("")],
      ["student-id", ["Student ID: A", "72849063"].join("")],
      ["student-id", ["Student number: ", "98274906"].join("")],
      ["birth-date", ["Date of birth: ", "2001-04-16"].join("")],
      ["internal-host", ["https://staff.portal", ".internal/sign-in"].join("")],
      ["institution-tenant", ["https://district", ".sharepoint.com/sites/staff"].join("")],
      ["private-network", ["192.168", ".121.24"].join("")],
      ["private-network", ["100.79", ".121.24"].join("")],
      ["private-network", ["Address: 169.254", ".121.24."].join("")],
      ["private-network", ["http://[fd7a", ":115c:a1e0::1234]:3938"].join("")],
      ["private-network", ["fe80", "::12%en0"].join("")],
      ["private-network", ["Address: fc00", "::12."].join("")],
      ["local-user-path", ["/Users", "/operator-station/Documents"].join("")],
      ["local-user-path", ["C:\\Users", "\\operator-station\\Documents"].join("")],
      ["terminal-handle", ["term_", "11fbc81a-292c-46e6-935f-cc1153a946cf"].join("")],
      ["credential-value", ["xoxb-", "123456789012-234567890123-", "z".repeat(24)].join("")],
    ];
    for (const [rule, input] of cases) {
      assert.deepEqual(inspectTrackedFile("note.txt", text(input)), [{ path: "note.txt", rule }], rule);
      if (rule === "subject-name" || rule === "birth-date") {
        const path = "tests/support/fixtures/unreviewed.txt";
        assert.deepEqual(inspectTrackedFile(path, text(input)), [{ path, rule }], rule);
      }
    }
    assert.deepEqual(inspectTrackedFile("note.txt", text("Send the report to staff@example.org.")), []);
    assert.deepEqual(inspectTrackedFile("note.txt", text("staff@example.org https://staff.example.invalid /Users/example/Documents")), []);
    assert.deepEqual(inspectTrackedFile("note.txt", text("http://[::1] https://[2001:db8::1] fd7a::12345")), []);
    const sensitiveFilename = ["fixtures/staff", "@mail.vendor.com.txt"].join("");
    assert.deepEqual(inspectTrackedFile(sensitiveFilename, text("")), [
      { path: "[redacted tracked path]", rule: "account-email" },
      { path: "[redacted tracked path]", rule: "sensitive-filename" },
    ]);
  });

  it("detects quoted and adjacent HTML labels independently of the bare UCPath pattern", () => {
    const labeledEid = ["92", "823", "741"].join("");
    for (const label of ["EID", "employeeId", "employee_id", "employee ID", "Empl ID", "emplid"]) {
      for (const value of [`${label}: '${labeledEid}'`, `"${label}": "${labeledEid}"`, `'${label}': '${labeledEid}'`, `<td>${label}</td><td>${labeledEid}</td>`, `<th>${label}</th>\n<td class="value">${labeledEid}</td>`]) {
        assert.deepEqual(inspectTrackedFile("note.txt", text(value)), [{ path: "note.txt", rule: "eid" }]);
      }
    }
    assert.deepEqual(inspectTrackedFile("note.txt", text(labeledEid)), []);
    for (const value of [`'ssn': '${unknownSsn.replaceAll("-", "")}'`, `<td>SSN</td><td>${unknownSsn.replaceAll("-", "")}</td>`]) {
      assert.deepEqual(inspectTrackedFile("note.txt", text(value)), [{ path: "note.txt", rule: "ssn" }]);
    }
  });

  it("detects bare local hostnames in hostname settings", () => {
    const path = "config.txt";
    const hostname = ["relay-printer.office", ".local"].join("");
    for (const input of [`"hostname": "${hostname}"`, `DATABASE_HOST=${hostname}`, `databaseHost: ${hostname}:5432`, `origin: '${hostname}.'`]) {
      assert.deepEqual(inspectTrackedFile(path, text(input)), [{ path, rule: "internal-host" }]);
    }
    assert.deepEqual(inspectTrackedFile(path, text(`configPath: ${hostname}`)), []);
    assert.deepEqual(inspectTrackedFile(path, text(`hostname: ${hostname}.example.org`)), []);
  });

  it("checks UTF-8 with NUL and UTF-16 in either byte order for identifiers and credentials", () => {
    const labeledEid = ["92", "823", "741"].join("");
    const credential = ["ghp_", "b".repeat(36)].join("");
    const note = `Employee ID: ${labeledEid}\nSSN: ${unknownSsn}\n${credential}\nRésumé`;
    const littleEndian = Buffer.from(note, "utf16le");
    const bigEndian = Buffer.from(littleEndian).swap16();
    for (const content of [
      text(note), text(`${note}\0`), text(note.replaceAll("", "\0")),
      littleEndian, bigEndian,
      Buffer.concat([Buffer.from([0xff, 0xfe]), littleEndian]),
      Buffer.concat([Buffer.from([0xfe, 0xff]), bigEndian]),
    ]) {
      for (const path of ["note.txt", "note.png", "note.webp"]) {
        assert.deepEqual(inspectTrackedFile(path, content), [
          { path, rule: "credential-value" }, { path, rule: "eid" }, { path, rule: "ssn" },
        ]);
      }
    }
    for (const content of [Buffer.from([0xff, 0x81, 0x80]), Buffer.from([0xff, 0xfe, 0x00])]) {
      assert.deepEqual(inspectTrackedFile("note.txt", content), [{ path: "note.txt", rule: "unsupported-text-encoding" }]);
    }
  });

  it("requires both an approved synthetic token and a synthetic location", () => {
    const knownSynthetic = ["1000", "0001"].join("");
    const knownSyntheticStudent = ["A", "0".repeat(8)].join("");
    assert.deepEqual(inspectTrackedFile("tests/new.test.ts", text(knownSynthetic)), []);
    assert.deepEqual(inspectTrackedFile("src/models/fields/registry.ts", text(knownSyntheticStudent)), []);
    assert.deepEqual(inspectTrackedFile("new-note.md", text(knownSyntheticStudent)), [{ path: "new-note.md", rule: "student-id" }]);
    for (const path of ["src/models/systems/crm/read-onboarding-dates.ts", "src/models/systems/ucpath/read-transaction-findings.ts"]) {
      assert.deepEqual(inspectTrackedFile(path, text(knownSynthetic)), []);
    }
    assert.deepEqual(inspectTrackedFile("src/models/systems/ucpath/contact-contract.ts", text(knownSynthetic)), [{ path: "src/models/systems/ucpath/contact-contract.ts", rule: "eid" }]);
    const findingsContract = "src/models/systems/ucpath/read-transaction-findings.ts";
    assert.deepEqual(inspectTrackedFile(findingsContract, readFileSync(new URL(`../../../${findingsContract}`, import.meta.url))), []);
    assert.deepEqual(inspectTrackedFile("new-note.md", text(knownSynthetic)), [{ path: "new-note.md", rule: "eid" }]);
    for (const path of ["tests/new.test.ts", "src/models/systems/crm/read-onboarding-dates.ts", "src/models/systems/ucpath/contact-contract.ts", "src/models/systems/ucpath/read-transaction-findings.ts", "tests/support/fixtures/documents/synthetic-sample.pdf"]) {
      assert.ok(inspectTrackedFile(path, text(`${unknownEid} ${unknownSsn}`)).some(({ rule }) => rule === "eid"));
      assert.ok(inspectTrackedFile(path, text(`${unknownEid} ${unknownSsn}`)).some(({ rule }) => rule === "ssn"));
    }
  });

  it("never lets synthetic allowances bypass credential detection", () => {
    const credential = ["ghp_", "a".repeat(36)].join("");
    for (const path of ["tests/new.test.ts", ".env.example", "src/models/systems/crm/read-onboarding-dates.ts", "src/models/systems/ucpath/contact-contract.ts", "src/models/systems/ucpath/read-transaction-findings.ts"]) {
      assert.deepEqual(inspectTrackedFile(path, text(credential)), [
        { path, rule: "credential-value" },
        ...(path === ".env.example" ? [{ path, rule: "environment-file" }] : []),
      ]);
    }
    for (const path of ["tests/architecture/runs/evidence-receipt.test.ts", "tests/rules/redaction/redaction.test.ts"]) {
      const existing = readFileSync(new URL(`../../../${path}`, import.meta.url));
      assert.deepEqual(inspectTrackedFile(path, existing), []);
      assert.ok(inspectTrackedFile(path, Buffer.concat([existing, text(credential)])).some(({ rule }) => rule === "credential-value"));
    }
    const key = ["-----BEGIN PRIVATE", " KEY-----\nsecret\n-----END PRIVATE", " KEY-----"].join("");
    assert.deepEqual(inspectTrackedFile("key.txt", text(key)), [{ path: "key.txt", rule: "credential-value" }]);
  });

  it("rejects literal API-key assignments without provider prefixes", () => {
    const path = "settings.txt";
    const key = ["tV4r8", "-Np5s", "9qW2H"].join("");
    for (const input of [`SERVICE_API_KEY=${key}`, `apiKey = '${key}'`, `"api_key": "${key}"`]) {
      assert.deepEqual(inspectTrackedFile(path, text(input)), [{ path, rule: "credential-value" }]);
    }
    assert.deepEqual(inspectTrackedFile(path, text("apiKey = process.env.SERVICE_API_KEY")), []);
  });

  it.each(["fullName", "firstName", "lastName", "middleName", "middleInitial", "livedName", "suffix", "supervisor"])(
    "rejects unreviewed %s examples in the canonical field registry", (field) => {
      const path = "src/models/fields/registry.ts";
      const registry = readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
      const examples = new RegExp(`(${field}: defineCanonicalField\\(\\{[\\s\\S]*?examples: )\\[[^\\]]*\\]`, "u");
      const seeded = registry.replace(examples, '$1["Archiveexample Unreviewedexample"]');
      assert.ok(seeded !== registry);
      assert.deepEqual(inspectTrackedFile(path, text(registry)), []);
      assert.deepEqual(inspectTrackedFile(path, text(seeded)), [{ path, rule: "subject-name" }]);
    });

  it.each([
    ["src/models/fields/registry.ts", 'examples: ["Sampleworker, Casefixture", "Casefixture Sampleworker"]'],
    ["src/models/fields/registry.ts", 'examples: ["Sampleworker, Casefixture"]'],
    ["src/models/systems/new-kronos/search-employee.ts", 'displayName: "Exampleperson, Timecard"'],
  ])("detects a removed name seeded into %s at %s", (path, example) => {
    const fixture = readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
    assert.ok(fixture.includes(example));
    assert.deepEqual(inspectTrackedFile(path, text(fixture)), []);
    const name = `${removedNameLast}, ${removedNameFirst}`;
    const seeded = fixture.replace(example, example.replace(/"[^"]+"/u, `"${name}"`));
    assert.ok(inspectTrackedFile(path, text(seeded)).some(({ rule }) => rule === "removed-subject-name"));
  });

  it("detects uppercase removed names under employee labels and in surname-first display names", () => {
    const first = removedNameFirst.toUpperCase();
    const last = removedNameLast.toUpperCase();
    const path = "notes.txt";
    for (const input of [
      `Employee name: ${first} ${last}`,
      `EMPLOYEE NAME: ${last}, ${first}`,
      `displayName: "${last}, ${first}"`,
    ]) {
      assert.deepEqual(inspectTrackedFile(path, text(input)), [{ path, rule: "removed-subject-name" }]);
    }
  });

  it("detects unlabeled first-last and full names with case and whitespace differences", () => {
    const path = "notes.txt";
    for (const input of [
      `"${removedNameFirst.toUpperCase()}   ${removedNameLast}"`,
      `Ask ${removedNameFirst} Inez\t${removedNameLast.toLowerCase()} about the report.`,
      `'${removedNameLast}, ${removedNameFirst} Inez'`,
      `"${removedNameFirst}\\t${removedNameLast}"`,
      `"${removedNameFirst}&#160;${removedNameLast}"`,
      `"${removedNameFirst}\\u00A0${removedNameLast}"`,
    ]) {
      assert.deepEqual(inspectTrackedFile(path, text(input)), [{ path, rule: "removed-subject-name" }]);
    }
    assert.deepEqual(inspectTrackedFile(path, text(`${removedNameFirst} ${removedNameLast}ton`)), []);
    assert.deepEqual(inspectTrackedFile(`${removedNameFirst} ${removedNameLast}.txt`, text("")), [
      { path: "[redacted tracked path]", rule: "removed-subject-name" },
      { path: "[redacted tracked path]", rule: "sensitive-filename" },
    ]);
  });

  it("scopes reviewed subject examples to their original fixture locations", () => {
    for (const [path, rule] of [
      ["src/models/workflows/person-lookup/input.ts", "birth-date"],
      ["src/models/workflows/onboarding/input.ts", "subject-name"],
    ]) {
      const fixture = readFileSync(new URL(`../../../${path}`, import.meta.url));
      assert.ok(!inspectTrackedFile(path, fixture).some(finding => finding.rule === rule));
      assert.ok(inspectTrackedFile("tests/support/fixtures/copied.ts", fixture).some(finding => finding.rule === rule));
    }
  });

  it("limits a synthetic SharePoint tenant to its reviewed test fixtures", () => {
    const path = "tests/backend/assistant/scenarios/applied-edits.ts";
    const fixture = readFileSync(new URL(`../../../${path}`, import.meta.url));
    assert.ok(!inspectTrackedFile(path, fixture).some(finding => finding.rule === "institution-tenant"));
    assert.ok(inspectTrackedFile("tests/support/fixtures/copied.ts", fixture).some(finding => finding.rule === "institution-tenant"));
    const added = text(["\nhttps://unreviewed", ".sharepoint.com/site\n"].join(""));
    assert.ok(inspectTrackedFile(path, Buffer.concat([fixture, added])).some(finding => finding.rule === "institution-tenant"));
  });

  it("keeps deployment exceptions and synthetic accounts scoped to their existing locations", () => {
    for (const [path, rule] of [
      ["src/models/config/schema.ts", "internal-host"],
      ["src/models/config/schema.ts", "institution-tenant"],
      ["tests/backend/profiles/profile-session.integration.test.ts", "account-email"],
    ]) {
      const fixture = readFileSync(new URL(`../../../${path}`, import.meta.url));
      assert.ok(!inspectTrackedFile(path, fixture).some(finding => finding.rule === rule));
      assert.ok(inspectTrackedFile("tests/support/fixtures/copied.ts", fixture).some(finding => finding.rule === rule));
    }
    const account = text(["another-account", "@mail.vendor.com"].join(""));
    assert.ok(inspectTrackedFile("tests/backend/profiles/profile-session.integration.test.ts", account)
      .some(finding => finding.rule === "account-email"));
  });

  it("fails closed without forwarding Git diagnostics when the index cannot be read", () => {
    const cwd = mkdtempSync(join(tmpdir(), "relay-privacy-unreadable-"));
    try {
      const result = spawnSync(process.execPath, ["--import", testProcessImport(), fileURLToPath(new URL("../../../scripts/verify/privacy.ts", import.meta.url))], { cwd, encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "Privacy check failed: scan-error.\n");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it.each(["tests/data/workflow/private-input.txt", "tests/data", "Tests/Data/workflow/private-input.txt"])(
    "refuses private test data staged at %s without reporting its path",
    (path) => {
      const cwd = mkdtempSync(join(tmpdir(), "relay-privacy-test-data-"));
      try {
        execFileSync("git", ["init", "-q"], { cwd });
        const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: "", encoding: "utf8" }).trim();
        execFileSync("git", ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { cwd });
        const result = spawnSync(process.execPath, ["--import", testProcessImport(), fileURLToPath(new URL("../../../scripts/verify/privacy.ts", import.meta.url))], { cwd, encoding: "utf8" });
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stderr, '"tests/data/": private-test-data-path\n');
      } finally { rmSync(cwd, { recursive: true, force: true }); }
    },
  );

  it("reads staged blobs, ignores untracked files, and returns deterministic value-free CLI failures", () => {
    const cwd = mkdtempSync(join(tmpdir(), "relay-privacy-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd });
      for (const path of ["z.txt", "a/note.txt"]) {
        mkdirSync(dirname(join(cwd, path)), { recursive: true });
        writeFileSync(join(cwd, path), `${unknownEid}\n${unknownSsn}\n${removedNameFirst} ${removedNameLast}`);
      }
      execFileSync("git", ["add", "--", "."], { cwd });
      writeFileSync(join(cwd, "z.txt"), "clean worktree replacement");
      writeFileSync(join(cwd, "untracked.csv"), unknownEid);
      const findings = scanTrackedFiles(cwd);
      assert.deepEqual(findings, [
        { path: "a/note.txt", rule: "eid" }, { path: "a/note.txt", rule: "removed-subject-name" }, { path: "a/note.txt", rule: "ssn" },
        { path: "z.txt", rule: "eid" }, { path: "z.txt", rule: "removed-subject-name" }, { path: "z.txt", rule: "ssn" },
      ]);
      const result = spawnSync(process.execPath, ["--import", testProcessImport(), fileURLToPath(new URL("../../../scripts/verify/privacy.ts", import.meta.url))], { cwd, encoding: "utf8" });
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stderr, findings.map(({ path, rule }) => `${JSON.stringify(path)}: ${rule}\n`).join(""));
      assert.ok(!`${result.stdout}${result.stderr}`.includes(unknownEid));
      assert.ok(!`${result.stdout}${result.stderr}`.includes(unknownSsn));
      assert.ok(!`${result.stdout}${result.stderr}`.includes(removedNameLast));
      execFileSync("git", ["add", "--", "z.txt"], { cwd });
      assert.deepEqual(scanTrackedFiles(cwd), findings.filter(({ path }) => path === "a/note.txt"));
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
});
