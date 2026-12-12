import { execFileSync } from "node:child_process";
import { createHash, hash } from "node:crypto";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import synthetic from "./privacy-synthetic.json" with { type: "json" };

function isCredentialPath(path: string): boolean {
  return /(?:^|\/)\.?(?:credentials?|secrets?|auth|tokens?)(?:\.(?:json|ya?ml|toml|txt|ini|conf|cfg|properties|env|csv|xml|db|sqlite3?))?$|(?:^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|\.npmrc|\.pypirc|\.netrc|\.git-credentials|test-data\.local\.json)$|\.(?:pem|key|p12|pfx|jks)$/iu.test(path)
    || /(?:^|\/)(?:credentials|\.ssh|\.aws|\.kube)\//iu.test(path);
}

export interface PrivacyFinding { readonly path: string; readonly rule: string }

const fixtureFiles = new Map(synthetic.fixtureFiles.map(({ path, sha256 }) => [path, sha256]));
const sourcePaths = new Set(synthetic.sourcePaths);
const publicConfigFiles = new Map<string, string>(synthetic.publicConfigFiles.map(({ path, sha256 }) => [path, sha256]));
const credentialCanaries = new Map(synthetic.credentialCanaries.map(({ path, sha256 }) => [path, sha256]));
const scopedExamples = new Set(synthetic.scopedExamples.flatMap(({ rule, sha256, paths }) =>
  paths.map(path => `${rule}:${path}:${sha256}`)));
const removedSubjectNames = Object.entries(synthetic.removedSubjectNameDigests).map(([wordCount, digests]) => ({
  wordCount: Number(wordCount),
  digests: new Set(digests),
}));
const namePhrases = /(?<![\p{L}\p{M}])[\p{L}\p{M}]+(?:['’-][\p{L}\p{M}]+)*\.?(?:[,\s]+[\p{L}\p{M}]+(?:['’-][\p{L}\p{M}]+)*\.?)+/gu;
const allowedTokens = {
  eid: new Set(synthetic.eid),
  ssn: new Set(synthetic.ssn),
  "student-id": new Set(synthetic.studentId),
};
const valueRules = [
  { rule: "eid", pattern: /\b(?:eid|employee[ _]?id|empl[ _]?id|person[ _-]?id)["'\s:=]{0,12}(\d{8})\b|\b(10\d{6})\b/giu },
  { rule: "ssn", pattern: /(?<!\d)(\d{3}-\d{2}-\d{4})(?!\d)|\b(?:ssn|social security(?: number)?)["'\s:=]{0,12}(\d{9})\b/giu },
  { rule: "student-id", pattern: /\b(?:student[ _-]?(?:id|number)|campus[ _-]?id|pid)["'\s:=]{1,12}([a-z]\d{8}|\d{7,10})\b|\b(A\d{8})\b/giu },
  { rule: "birth-date", pattern: /\b(?:dob|date[ _-]?of[ _-]?birth|birth[ _-]?date|birthday)["'\s:=]{1,14}(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/giu },
  { rule: "subject-name", pattern: /\b(?:[Ee]mployee|[Ss]tudent|[Ss]ubject|[Ll]egal|[Ff]ull|[Pp]referred)[ _-]?[Nn]ame["'\s:=]{1,12}([\p{Lu}][\p{Ll}'’-]+(?:[ ,]+[\p{Lu}][\p{Ll}'’-]+){1,3})\b/gu },
] as const;
const accountEmail = /(?<![\w.@])[a-z0-9][a-z0-9._%+-]*@([a-z0-9][a-z0-9.-]*\.[a-z]{2,})(?![\w@-]|\.+[\w@-])/giu;
const publicEmailDomain = /(?:^|\.)example\.(?:com|net|org)$|^(?:users\.)?noreply\.github\.com$|\.(?:example|test|invalid)$/iu;
const deploymentRules = [
  { rule: "internal-host", pattern: /(?<![\w.@-])(?:[a-z\d][a-z\d-]*\.)+(?:edu|internal|corp|lan|ts\.net)\b|\b(?:https?|ssh):\/\/(?:[a-z\d][a-z\d-]*\.)+local\b/giu },
  { rule: "internal-host", pattern: /\b[\w-]*(?:host(?:name)?|server(?:name)?|domain|origin|endpoint|url|address)["']?[ \t]*[:=][ \t]*["'`]?((?:[a-z\d][a-z\d-]*\.)+local)(?![\w-]|\.[\w.-])/giu },
  { rule: "institution-tenant", pattern: /(?<![\w.@-])(?:[a-z\d][a-z\d-]*\.)+(?:sharepoint\.com|service-now\.com|my\.site\.com|hylandcloud\.com|kualibuild\.com|mykronos\.com|kronos\.net)\b/giu },
  { rule: "private-network", pattern: /(?<![\w.])(?:10\.\d{1,3}|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}(?!\w|\.[\w.])|(?<![\w:])(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):[\da-f:]+(?:\.\d{1,3}){0,3}(?![\w:]|\.[\w.])/giu },
  { rule: "local-user-path", pattern: /(?:^|[\s="'(":\x60])(?:[a-z]:[\\/]+Users[\\/]+|\/(?:mnt\/[a-z]\/Users|Users|home)\/)(?!example(?![\w.-]))[a-z][\w.-]*|\/private\/var\/folders\/[\w.-]+/giu },
  { rule: "terminal-handle", pattern: /\b(?:term_|orca_session_id:|session:)[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\b/giu },
] as const;
const credentialPattern = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:proj-)?[A-Za-z0-9_-]{32,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{20,})\b/gu;
const apiKeyAssignment = /\b(?:[\w-]*[_-])?api[ _-]?key["']?[ \t]*[:=][ \t]*(?:(["'`])([\w./+~=-]{12,})\1|([\w+/=-]{12,})(?=$|[\s,;#}]))/giu;

function isScopedExample(rule: string, path: string | undefined, value: string): boolean {
  if (path === undefined || (rule === "account-email" && !path.startsWith("tests/"))) return false;
  const digest = createHash("sha256").update(value.toUpperCase()).digest("hex");
  return scopedExamples.has(`${rule}:${path}:${digest}`);
}

function containsRemovedName(words: string[]) {
  for (const { wordCount, digests } of removedSubjectNames) {
    for (let start = 0; start <= words.length - wordCount; start++) {
      const name = words.slice(start, start + wordCount).join(" ");
      if (digests.has(hash("sha256", name, "hex"))) return true;
    }
  }
  return false;
}

function hasRemovedSubjectName(text: string): boolean {
  const normalized = text
    .replace(/\\[tnrvf]|&(?:nbsp|#160|#xa0);/giu, " ")
    .replace(/\\(?:u\{[\da-f]{1,6}\}|u[\da-f]{4}|x[\da-f]{2})/giu, escape => {
      const point = Number.parseInt(escape.replace(/^\\[ux]\{?/iu, ""), 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : escape;
    })
    .normalize("NFC").toLowerCase();
  for (const [phrase] of normalized.matchAll(namePhrases)) {
    const words = phrase.replace(/\.(?=[,\s]|$)/gu, "").split(/[,\s]+/u);
    if (containsRemovedName(words)) return true;
  }
  return false;
}

function hasUnreviewedRegistryName(path: string, text: string): boolean {
  if (path !== "src/models/fields/registry.ts") return false;
  const nameFields = /^[ \t]*(?:fullName|firstName|lastName|middleName|middleInitial|livedName|suffix|supervisor)\s*:\s*defineCanonicalField\s*\(\s*\{([\s\S]*?)^[ \t]*\}\s*\)\s*,/gmu;
  for (const [, field] of text.matchAll(nameFields)) {
    const examples = /\bexamples:\s*\[([^\]]*)\]/u.exec(field)?.[1] ?? "";
    if ([...examples.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\r\n])*)\1/gu)]
      .some(([, , example]) => !isScopedExample("subject-name", path, example))) return true;
  }
  return false;
}

function inspectDeploymentText(text: string, rules: Set<string>, path?: string): void {
  for (const [address, domain] of text.matchAll(accountEmail)) {
    if (!publicEmailDomain.test(domain) && !isScopedExample("account-email", path, address)) rules.add("account-email");
  }
  for (const { rule, pattern } of deploymentRules) {
    for (const [expression, hostname] of text.matchAll(pattern)) {
      const match = hostname ?? expression;
      if (rule === "private-network" && !isIP(match)) continue;
      if ((rule === "institution-tenant" || rule === "internal-host") && isScopedExample(rule, path, match)) continue;
      rules.add(rule);
      break;
    }
  }
}

function decodeText(content: Buffer): string[] {
  const encodings = ["utf-8"];
  if (content[0] === 0xff && content[1] === 0xfe) encodings.push("utf-16le");
  else if (content[0] === 0xfe && content[1] === 0xff) encodings.push("utf-16be");
  else {
    let evenZeros = 0;
    let oddZeros = 0;
    for (let index = 0; index < content.length; index++) {
      if (content[index] !== 0) continue;
      if (index % 2) oddZeros++;
      else evenZeros++;
    }
    if (oddZeros > content.length / 4 && evenZeros < content.length / 20) encodings.push("utf-16le");
    if (evenZeros > content.length / 4 && oddZeros < content.length / 20) encodings.push("utf-16be");
  }
  const texts: string[] = [];
  for (const encoding of encodings) {
    try { texts.push(new TextDecoder(encoding, { fatal: true }).decode(content).replaceAll("\0", "")); }
    catch { continue; }
  }
  return [...new Set(texts)];
}

function inspectValues(valueText: string, path: string, rules: Set<string>, syntheticPath: boolean) {
  inspectDeploymentText(valueText, rules, path);
  for (const { rule, pattern } of valueRules) {
    for (const match of valueText.matchAll(pattern)) {
      const value = (match[1] ?? match[2]).replaceAll("-", "").toUpperCase();
      const digest = createHash("sha256").update(value).digest("hex");
      const approved = rule === "birth-date" || rule === "subject-name"
        ? scopedExamples.has(`${rule}:${path}:${digest}`)
        : syntheticPath && allowedTokens[rule].has(digest);
      if (!approved) rules.add(rule);
    }
  }
}

function inspectText(text: string, path: string, rules: Set<string>) {
  if (hasRemovedSubjectName(text)) rules.add("removed-subject-name");
  const credentials = [
    ...Array.from(text.matchAll(credentialPattern), ([value]) => value),
    ...Array.from(text.matchAll(apiKeyAssignment), ([, , quoted, bare]) => quoted ?? bare),
  ];
  if (credentials.some(value => credentialCanaries.get(path) !== createHash("sha256").update(value).digest("hex"))) {
    rules.add("credential-value");
  }
  if (hasUnreviewedRegistryName(path, text)) rules.add("subject-name");
  const syntheticPath = path.startsWith("tests/") || sourcePaths.has(path);
  for (const valueText of new Set([text, text.replace(/<[^>]*>/gu, " ")])) {
    inspectValues(valueText, path, rules, syntheticPath);
  }
}

function trackedTexts(path: string, content: Buffer, rules: Set<string>) {
  const digest = createHash("sha256").update(content).digest("hex");
  const reviewedFixture = fixtureFiles.get(path) === digest;
  if (/(?:^|\/)\.local-private(?:\/|$)/u.test(path)) rules.add("private-directory");
  if (/(?:^|\/)\.env(?:\.[^/]*)?$/iu.test(path)) rules.add("environment-file");
  if (/\.(?:xlsx?|csv|tsv|pdf)$/iu.test(path) && !reviewedFixture) rules.add("private-document");
  if (isCredentialPath(path) && publicConfigFiles.get(path) !== digest) rules.add("credential-file");
  return decodeTrackedFile(path, content, reviewedFixture, rules);
}

function decodeTrackedFile(path: string, content: Buffer, reviewedFixture: boolean, rules: Set<string>) {
  const binaryImage = (/\.png$/iu.test(path) && content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    || (/\.webp$/iu.test(path) && content.subarray(0, 4).equals(Buffer.from("RIFF")) && content.subarray(8, 12).equals(Buffer.from("WEBP")));
  if (binaryImage && !reviewedFixture) rules.add("unreviewed-raster");
  const texts = binaryImage ? [content.toString("utf8").replaceAll("\0", "")]
    : reviewedFixture ? [] : decodeText(content);
  if (!binaryImage && !reviewedFixture && !texts.length) rules.add("unsupported-text-encoding");
  return texts;
}

export function inspectTrackedFile(path: string, content: Buffer): PrivacyFinding[] {
  const rules = new Set<string>();
  inspectDeploymentText(path, rules);
  if (hasRemovedSubjectName(path)) rules.add("removed-subject-name");
  for (const { rule, pattern } of valueRules) {
    if (path.search(pattern) !== -1) rules.add(rule);
  }
  if (path.search(credentialPattern) !== -1 || path.search(apiKeyAssignment) !== -1) rules.add("credential-value");
  const reportedPath = rules.size ? "[redacted tracked path]" : path;
  if (rules.size) rules.add("sensitive-filename");
  for (const text of trackedTexts(path, content, rules)) inspectText(text, path, rules);
  return [...rules].sort().map((rule) => ({ path: reportedPath, rule }));
}

export function scanTrackedFiles(cwd: string): PrivacyFinding[] {
  const entries = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).split("\0").filter(Boolean);
  const findings: PrivacyFinding[] = [];
  for (const entry of entries) {
    const separator = entry.indexOf("\t");
    const metadata = entry.slice(0, separator);
    const path = entry.slice(separator + 1);
    if (/^tests\/data(?:\/|$)/iu.test(path)) {
      findings.push({ path: "tests/data/", rule: "private-test-data-path" });
      continue;
    }
    const [, object, stage] = metadata.split(" ");
    if (stage !== "0") throw new Error("Privacy scan requires a resolved Git index");
    const content = execFileSync("git", ["cat-file", "blob", object], { cwd, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    findings.push(...inspectTrackedFile(path, content));
  }
  return findings.sort((a, b) => a.path.localeCompare(b.path, "en") || a.rule.localeCompare(b.rule, "en"));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const findings = scanTrackedFiles(process.cwd());
    for (const { path, rule } of findings) console.error(`${JSON.stringify(path)}: ${rule}`);
    console.log(findings.length ? `Privacy check failed: ${findings.length} findings.` : "Privacy check passed (Git index).");
    process.exitCode = findings.length ? 1 : 0;
  } catch {
    console.error("Privacy check failed: scan-error.");
    process.exitCode = 1;
  }
}
