import { readFileSync } from "node:fs";
import ts from "typescript";

export function normalize(path: string): string {
  return path.replaceAll("\\", "/");
}

export function parse(file: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return parseContent(file, readFileSync(file, "utf8"), kind);
}

const parsedSources = new Map<string, { kind: ts.ScriptKind; source: ts.SourceFile }>();

export function parseContent(file: string, content: string, kind?: ts.ScriptKind): ts.SourceFile {
  const scriptKind = kind ?? (file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const cached = parsedSources.get(file);
  if (cached?.kind === scriptKind && cached.source.text === content) return cached.source;
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, scriptKind);
  parsedSources.set(file, { kind: scriptKind, source });
  return source;
}

export function visit(node: ts.Node, callback: (node: ts.Node) => void): void {
  callback(node);
  ts.forEachChild(node, (child) => visit(child, callback));
}
