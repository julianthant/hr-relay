type PdfObjects = ReadonlyMap<number, string>;

const OBJECT = /\b(\d{1,10})\s{1,3}\d{1,5}\s{1,3}obj\b/gu;
const STREAM = /\bstream\r?\n/u;

function first(text: string | undefined, pattern: RegExp, name: string): number {
  const value = text === undefined ? undefined : pattern.exec(text)?.[1];
  if (value === undefined) throw new Error(`The PDF names no ${name}`);
  return Number(value);
}

function streamLength(head: string, objects: PdfObjects): number {
  const reference = /\/Length\s+(\d+)\s+\d+\s+R/u.exec(head);
  if (reference === null) return first(head, /\/Length\s+(\d+)/u, 'stream length');
  return first(objects.get(Number(reference[1])), /^\s*(\d+)/u, 'stream length');
}

async function streamText(bytes: Uint8Array<ArrayBuffer>, packed: boolean): Promise<string> {
  const source = new Blob([bytes]).stream();
  const plain = packed ? source.pipeThrough(new DecompressionStream('deflate')) : source;
  return new TextDecoder('latin1').decode(await new Response(plain).arrayBuffer());
}

function packedObjects(text: string, head: string): PdfObjects {
  const start = first(head, /\/First\s+(\d+)/u, 'first packed object');
  const places = text.slice(0, start).trim().split(/\s+/u).map(Number);
  const numbers = places.filter((_, at) => at % 2 === 0), offsets = places.filter((_, at) => at % 2 === 1);
  return new Map(numbers.map((number, at) => [number, text.slice(start + offsets[at], at + 1 < offsets.length ? start + offsets[at + 1] : undefined)]));
}

async function readObjects(bytes: Uint8Array<ArrayBuffer>, text: string): Promise<PdfObjects> {
  const found = [...text.matchAll(OBJECT)].map(match => {
    const start = match.index + match[0].length, end = text.indexOf('endobj', start);
    return { number: Number(match[1]), start, body: text.slice(start, end === -1 ? undefined : end) };
  });
  const direct = new Map(found.map(({ number, body }) => [number, body]));
  const objects = new Map<number, string>();
  for (const { number, start, body } of found) {
    objects.set(number, body);
    const stream = STREAM.exec(body), head = body.slice(0, stream?.index);
    if (stream === null || !/\/Type\s*\/ObjStm\b/u.test(head)) continue;
    const from = start + stream.index + stream[0].length;
    const content = await streamText(bytes.slice(from, from + streamLength(head, direct)), head.includes('/FlateDecode'));
    for (const [packed, value] of packedObjects(content, head)) objects.set(packed, value);
  }
  return objects;
}

export async function pdfPageCount(bytes: Uint8Array<ArrayBuffer>): Promise<number> {
  const text = new TextDecoder('latin1').decode(bytes);
  if (/\/Encrypt\s+\d+\s+\d+\s+R/u.test(text)) throw new Error('The PDF is encrypted');
  const root = [...text.matchAll(/\/Root\s+(\d+)\s+\d+\s+R/gu)].at(-1)?.[1];
  if (root === undefined) throw new Error('The PDF names no catalog');
  const objects = await readObjects(bytes, text);
  const pages = first(objects.get(Number(root)), /\/Pages\s+(\d+)\s+\d+\s+R/u, 'page tree');
  return first(objects.get(pages), /\/Count\s+(\d+)/u, 'page count');
}
