export type ReplyLine = readonly string[];
export type ReplyLayoutBlock = Readonly<{ kind: "text" | "heading"; text: string }> | Readonly<{ kind: "list"; items: readonly ReplyLine[]; start?: number }>;
type Read = Readonly<{ block?: ReplyLayoutBlock; next: number }>;

const LIST_ITEM = /^(?:[-*]|(\d{1,3})\.) +(?![-*](?: |$))(\S.*)$/u;
const HEADING = /^#{1,6} +(\S.*)$/u;
const FENCE = /^\s*(?:```|~~~)/u;
const TABLE_RULE = /^:?-+:?$/u;
const BOLD = /(?:```|~~~)[\s\S]*?(?:```|~~~|$)|`[^`\n]*`|(?<![\p{L}\p{N}*])\*\*(?=[^\s*])([^*\n]*[^\s*])\*\*(?![\p{L}\p{N}*])/gu;

export function boldSegments(text: string): Readonly<{ text: string; bold: boolean }>[] {
  const segments: { text: string; bold: boolean }[] = [];
  let at = 0;
  for (const match of text.matchAll(BOLD)) {
    const bold = match.at(1);
    if (bold === undefined) continue;
    if (match.index > at) segments.push({ text: text.slice(at, match.index), bold: false });
    segments.push({ text: bold, bold: true });
    at = match.index + match[0].length;
  }
  if (at < text.length) segments.push({ text: text.slice(at), bold: false });
  return segments;
}

function listItem(line: string | undefined) {
  const match = line === undefined ? null : LIST_ITEM.exec(line);
  return match === null ? undefined : { number: match.at(1) === undefined ? undefined : Number(match[1]), text: match[2].trimEnd() };
}

const blank = (line: string | undefined) => line !== undefined && line.trim() === "";
const indented = (line: string | undefined) => line !== undefined && /^\s+\S/u.test(line);

function nestedEnd(lines: readonly string[], from: number): number {
  let next = from;
  while (next < lines.length && (blank(lines[next]) || indented(lines[next]) || listItem(lines[next]) !== undefined)) next++;
  return next;
}

function readList(lines: readonly string[], from: number): Read | undefined {
  const first = listItem(lines[from]);
  if (first === undefined) return undefined;
  const items: ReplyLine[] = [[first.text]];
  let next = from + 1;
  for (;;) {
    const at = blank(lines[next]) ? next + 1 : next, item = listItem(lines[at]);
    if (indented(lines[at])) return { next: nestedEnd(lines, from) };
    if (item === undefined || item.number !== (first.number === undefined ? undefined : first.number + items.length)) break;
    items.push([item.text]);
    next = at + 1;
  }
  return { block: { kind: "list", items, ...(first.number === undefined ? {} : { start: first.number }) }, next };
}

function tableCells(line: string | undefined): string[] | undefined {
  if (line === undefined || !/(?<!\\)\|/u.test(line)) return undefined;
  return line.trim().replace(/^\|/u, "").replace(/(?<!\\)\|$/u, "").split(/(?<!\\)\|/u).map(cell => cell.trim().replaceAll("\\|", "|"));
}

function tableRow(names: readonly string[], cells: readonly string[]): ReplyLine {
  return names.flatMap((name, index) => {
    const cell = cells.at(index);
    return [...(index === 0 ? [] : [" · "]), ...(name === "" ? [] : [`${name}: `]), cell === undefined || cell === "" ? "—" : cell];
  });
}

function readTable(lines: readonly string[], from: number): Read | undefined {
  const header = tableCells(lines[from]), rule = tableCells(lines[from + 1]);
  if (header === undefined || rule === undefined || !rule.every(cell => TABLE_RULE.test(cell))) return undefined;
  const rows: string[][] = [];
  for (let cells = tableCells(lines[from + 2]); cells !== undefined; cells = tableCells(lines[from + 2 + rows.length])) rows.push(cells);
  const next = from + 2 + rows.length;
  if (rows.length === 0 || rule.length !== header.length || rows.some(cells => cells.length > header.length)) return { next };
  const names = header.map(name => boldSegments(name).map(segment => segment.text).join("").replace(/:$/u, ""));
  return { block: { kind: "list", items: rows.map(cells => tableRow(names, cells)) }, next };
}

function readFence(lines: readonly string[], from: number): Read | undefined {
  if (!FENCE.test(lines[from])) return undefined;
  const end = lines.findIndex((line, index) => index > from && FENCE.test(line));
  return { next: end < 0 ? lines.length : end + 1 };
}

function readHeading(lines: readonly string[], from: number): Read | undefined {
  const match = HEADING.exec(lines[from]);
  return match === null ? undefined : { block: { kind: "heading", text: match[1].trimEnd() }, next: from + 1 };
}

export function modelReplyLayout(modelText: string): readonly ReplyLayoutBlock[] {
  const lines = modelText.trim().split(/\r?\n/u), blocks: ReplyLayoutBlock[] = [];
  let prose: string[] = [];
  const flush = () => {
    const text = prose.join("\n").replace(/^(?:[^\S\n]*\n)+|(?:\n[^\S\n]*)+$/gu, "");
    if (text.trim() !== "") blocks.push({ kind: "text", text });
    prose = [];
  };
  for (let at = 0; at < lines.length;) {
    const read: Read = readFence(lines, at) ?? readTable(lines, at) ?? readList(lines, at) ?? readHeading(lines, at) ?? { next: at + 1 };
    if (read.block === undefined) prose.push(...lines.slice(at, read.next));
    else {
      flush();
      blocks.push(read.block);
    }
    at = read.next;
  }
  flush();
  return blocks.length === 1 && blocks[0].kind === "text" ? [{ kind: "text", text: modelText }] : blocks;
}
