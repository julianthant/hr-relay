import type { Code, Nodes, PhrasingContent, Text } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { toString } from "mdast-util-to-string";
import { gfm } from "micromark-extension-gfm";
import { html } from "parse5";

export function markdownBlocks(source: string) {
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  return tree.children.map(node => ({
    node,
    text: toString(node),
    standalone: node.type === "paragraph" && node.children.length === 1 && node.children[0].type === "text"
      && node.position?.start.line === node.position?.end.line,
  }));
}

function physicalLines(value: string) {
  return Array.from((value + "\n").matchAll(/([^\r\n]*)(?:\r\n?|\n)/gu), match => match[1]);
}

export function draftLines(source: string) {
  const lines = physicalLines(source).map((raw, index) => ({ raw, number: index + 1, visible: "", plain: false }));
  for (const { node } of markdownBlocks(source)) {
    if (node.type !== "paragraph") continue;
    const closing = new Set(node.children.flatMap(child => child.type === "html" ? [child.value.toLowerCase()] : []));
    let depth = 0;
    for (const child of node.children) {
      if (child.type === "html") depth = htmlDepth(child.value, depth, closing);
      if (child.type === "break") continue;
      const position = child.position;
      if (!position) throw new Error("Missing Markdown source position");
      const start = position.start.line;
      const value = depth ? "\0" : draftText(child, lines[start - 1].visible, source);
      const parts = physicalLines(value);
      if (parts.length > position.end.line - start + 1) continue;
      for (const [offset, part] of parts.entries()) {
        const line = lines[start - 1 + offset];
        line.visible += part;
        line.plain = child.type === "text" && line.visible.trimEnd() === line.raw.trimEnd();
      }
    }
  }
  return lines;
}

function draftText(node: PhrasingContent, prefix: string, source: string): string {
  if (node.type === "inlineCode" && /^Docs unaffected:[ \t]*$/u.test(prefix)) return "`" + node.value + "`";
  if (node.type === "delete" && prefix.includes("#/") && node.children.every(child => child.type === "text") && node.position) {
    return source.slice(node.position.start.offset, node.position.end.offset);
  }
  return prose(node);
}

function htmlDepth(value: string, depth: number, closing: Set<string>) {
  const bare = /^<([a-z][a-z0-9]*)>$/iu.exec(value)?.[1].toLowerCase();
  if (bare && html.getTagID(bare) === html.TAG_ID.UNKNOWN && !closing.has(`</${bare}>`)) return depth;
  if (value.startsWith("</")) return Math.max(0, depth - 1);
  if (/^<[a-z]/iu.test(value) && !/\/>$/u.test(value) && !/^<(?:br|hr|img|input|wbr)\b/iu.test(value)) return depth + 1;
  return depth;
}

function prose(node: PhrasingContent): string {
  if (node.type === "text") return node.value;
  if (node.type === "delete" || !("children" in node) || node.children.some(child => child.type === "html")) return "\0";
  return node.children.map(prose).join("");
}

interface Fragment {
  value: string;
  code: boolean;
  column: number;
}

interface PageLine {
  raw: string;
  number: number;
  heading: string;
  fragments: Fragment[];
  links: string[];
}

function pageLine(raw: string, index: number): PageLine {
  return { raw, number: index + 1, heading: "", fragments: [], links: [] };
}

function destination(node: Nodes, definitions: Map<string, string>) {
  if (node.type === "link" || node.type === "image") return node.url;
  if (node.type === "linkReference" || node.type === "imageReference") return definitions.get(node.identifier);
  return undefined;
}

function collectDefinitions(node: Nodes, definitions: Map<string, string>): void {
  if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
  if ("children" in node) {
    for (const child of node.children) collectDefinitions(child, definitions);
  }
}

function addLiteralLines(node: Text | Code, lines: PageLine[], source: string, context: { index: number; column: number }) {
  if (!node.position) throw new Error("Missing Markdown source position");
  const { start, end } = node.position;
  const fenced = node.type === "code" && /^ {0,3}(?:`{3,}|~{3,})/u.test(source.slice(start.offset, end.offset));
  for (const [offset, value] of physicalLines(node.value).entries()) {
    const delta = offset + Number(fenced);
    if (delta > end.line - start.line) break;
    lines[context.index + delta].fragments.push({ value, code: false, column: context.column });
  }
}

export function markdownPage(source: string, purpose: "existence" | "impact" = "existence") {
  const lines = physicalLines(source).map(pageLine);
  const blocks = markdownBlocks(source);
  const definitions = new Map<string, string>();
  for (const { node } of blocks) collectDefinitions(node, definitions);
  const scripts: string[] = [];
  function visit(node: Nodes, column = -1, shift = 0): void {
    if (!node.position) throw new Error("Missing Markdown source position");
    const index = node.position.start.line - 1 + shift;
    const line = lines[index];
    const url = destination(node, definitions);
    if (url !== undefined) {
      line.links.push(url);
      if (purpose === "impact") return;
    }
    if (node.type === "code" || node.type === "inlineCode" || node.type === "text") scripts.push(node.value);
    if (node.type === "inlineCode") line.fragments.push({ value: node.value, code: true, column });
    if (node.type === "text" || (node.type === "code" && purpose === "impact")) {
      addLiteralLines(node, lines, source, { index, column });
    }
    if ("children" in node) node.children.forEach((child, i) => visit(child, node.type === "tableRow" ? i : column, shift));
  }
  for (const { node, text } of blocks) {
    if (!node.position) throw new Error("Missing Markdown source position");
    const index = node.position.start.line - 1;
    if (node.type === "heading") lines[index].heading = text;
    if (node.type === "paragraph" && lines[index].raw.startsWith("|")) {
      const [table] = markdownBlocks("| A | B |\n| - | - |\n" + source.slice(node.position.start.offset, node.position.end.offset));
      if (table.node.type === "table" && table.node.children.length === node.position.end.line - index + 1) {
        table.node.children.slice(1).forEach(row => visit(row, -1, index - 2));
        continue;
      }
    }
    visit(node);
  }
  return { lines, scripts };
}
