import ts from "typescript";
import { bindingName } from "./log-scan-bindings.js";

const SENSITIVE_ROOTS = [
  "password", "passwd", "passphrase", "secret", "credential", "privatekey",
  "apikey", "accesskey", "authtoken", "bearertoken", "sessiontoken", "refreshtoken",
  "cookie", "storagestate", "ssn",
] as const;

const DIRECT_IDENTIFIER_BINDING_NAMES = new Set([
  "approvableeids",
  "approvedemplid",
  "bindingeid",
  "candidateeids",
  "crmeid",
  "datesobservedeid",
  "displayedeid",
  "displayedeidafterstage",
  "displayedeidraw",
  "disagreeing",
  "disagreeingname",
  "documenteid",
  "documenteidinput",
  "documenteidsecretvalue",
  "documenteidtext",
  "documenteidvalue",
  "eid",
  "eidsuffix",
  "employeeeid",
  "employeeid",
  "employeename",
  "emplid",
  "expectedeid",
  "expectedeidinput",
  "expectedname",
  "fulleid",
  "idempotencykey",
  "matchedeid",
  "namesearcheid",
  "naturalkey",
  "observedeid",
  "observedemployeeid",
  "outputeid",
  "parsedeid",
  "ppseid",
  "permanentkey",
  "queriedeid",
  "raweid",
  "recordobservedeid",
  "roweid",
  "sweepsubjectemplid",
  "timekeepername",
  "tieeids",
  "unreadableeid",
]);

export function isDirectIdentifierBindingName(name: string): boolean {
  const normalized = normalize(name);
  if (DIRECT_IDENTIFIER_BINDING_NAMES.has(normalized)) return true;
  const compact = name.replaceAll(/[^A-Za-z0-9]/gu, "");
  const structuralFamily = /(?:Eid|Eids|EIDs|EmplId|EmplIds|EmployeeId|EmployeeIds)$/u.test(compact);
  if (!structuralFamily) return false;

  return !/(?:matches|equals|differsfrom|contains)[a-z0-9]*(?:eids?|emplids?|employeeids?)$/u
    .test(normalized);
}

const DESCRIPTOR_SUFFIXES = [
  "name", "names", "id", "ids", "path", "paths", "prefix", "prefixes",
  "file", "files", "family", "families", "spec", "specs", "env", "envs",
  "count", "length", "label", "labels", "kind", "type", "classification",
  "field", "fields", "schema", "policy", "poll", "polls", "pollms",
] as const;

function normalize(name: string): string {
  return name.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
}

function isDescriptorSuffixed(normalized: string, root: string): boolean {
  return DESCRIPTOR_SUFFIXES.some((suffix) =>
    normalized.endsWith(suffix) && normalized.length > root.length);
}

function isCredentialDescriptorBindingName(name: string): boolean {
  const normalized = normalize(name);
  const root = SENSITIVE_ROOTS.find((candidate) => normalized.includes(candidate));
  return root !== undefined && isDescriptorSuffixed(normalized, root);
}

export function isSensitiveBindingName(name: string): boolean {
  const normalized = normalize(name);
  if (isDirectIdentifierBindingName(name)) return true;
  const root = SENSITIVE_ROOTS.find((candidate) => normalized.includes(candidate));
  if (root === undefined) return false;
  return !isCredentialDescriptorBindingName(name);
}

export function descriptorLoopBindings(source: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  function addNames(list: ts.VariableDeclarationList): void {
    for (const declaration of list.declarations) {
      if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
    }
  }
  function visit(node: ts.Node): void {
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const source = bindingName(node.expression);
      const isDescriptorCollection = source !== undefined
        && SENSITIVE_ROOTS.some((root) => normalize(source).includes(root))
        && !isSensitiveBindingName(source);
      if (isDescriptorCollection) addNames(node.initializer);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return names;
}
