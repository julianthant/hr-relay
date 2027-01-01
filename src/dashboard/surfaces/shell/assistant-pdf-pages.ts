type PdfObjects = ReadonlyMap<number, string>;
type PlainObject = Readonly<{ number: number; body: string; head: string; from: number | undefined; end: number }>;
type ByteBudget = { left: number };

const STREAM = /\bstream\r?\n/u;
const UNPACKED_BYTES = 32 * 1024 * 1024;

function first(text: string | undefined, pattern: RegExp, name: string): number {
  const value = text === undefined ? undefined : pattern.exec(text)?.[1];
  if (value === undefined) throw new Error(`The PDF names no ${name}`);
  return Number(value);
}

function plainObjects(text: string): readonly PlainObject[] {
  const found: PlainObject[] = [], opening = /\b(\d{1,10})\s{1,3}\d{1,5}\s{1,3}obj\b/gu;
  for (let match = opening.exec(text); match !== null; match = opening.exec(text)) {
    const start = opening.lastIndex, end = text.indexOf('endobj', start);
    if (end === -1) throw new Error('The PDF leaves an object open');
    const body = text.slice(start, end), stream = STREAM.exec(body);
    found.push({ number: Number(match[1]), body, head: body.slice(0, stream?.index), from: stream === null ? undefined : start + stream.index + stream[0].length, end });
    opening.lastIndex = end;
  }
  return found;
}

function streamLength(head: string, objects: PdfObjects): number {
  const reference = /\/Length\s+(\d+)\s+\d+\s+R/u.exec(head);
  if (reference === null) return first(head, /\/Length\s+(\d+)/u, 'stream length');
  return first(objects.get(Number(reference[1])), /^\s{0,9}(\d{1,10})(?!\d)/u, 'stream length');
}

function streamEnd(from: number, { head, end }: PlainObject, objects: PdfObjects): number {
  const last = from + streamLength(head, objects);
  if (last > end) throw new Error('The PDF names a stream longer than its object');
  return last;
}

async function streamText(bytes: Uint8Array<ArrayBuffer>, packed: boolean, budget: ByteBudget): Promise<string> {
  const source = new Blob([bytes]).stream(), decoder = new TextDecoder('latin1');
  const reader = (packed ? source.pipeThrough(new DecompressionStream('deflate')) : source).getReader();
  let text = '';
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      budget.left -= next.value.byteLength;
      if (budget.left < 0) throw new Error('The PDF unpacks to too many bytes');
      text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  return text;
}

function packedObjects(text: string, head: string): PdfObjects {
  const start = first(head, /\/First\s+(\d+)/u, 'first packed object');
  const places = text.slice(0, start).trim().split(/\s+/u).map(Number);
  const numbers = places.filter((_, at) => at % 2 === 0), offsets = places.filter((_, at) => at % 2 === 1);
  return new Map(numbers.map((number, at) => [number, text.slice(start + offsets[at], at + 1 < offsets.length ? start + offsets[at + 1] : undefined)]));
}

async function readObjects(bytes: Uint8Array<ArrayBuffer>, text: string): Promise<PdfObjects> {
  const found = plainObjects(text), direct = new Map(found.map(({ number, body }) => [number, body]));
  const objects = new Map<number, string>(), budget = { left: UNPACKED_BYTES };
  for (const object of found) {
    const { number, body, head, from } = object;
    objects.set(number, body);
    if (from === undefined || !/\/Type\s*\/ObjStm\b/u.test(head)) continue;
    const content = await streamText(bytes.slice(from, streamEnd(from, object, direct)), head.includes('/FlateDecode'), budget);
    for (const [packed, value] of packedObjects(content, head)) objects.set(packed, value);
  }
  for (const object of found) if (object.from !== undefined) streamEnd(object.from, object, objects);
  return objects;
}

export async function pdfPageCount(bytes: Uint8Array<ArrayBuffer>): Promise<number> {
  const text = new TextDecoder('latin1').decode(bytes);
  if (/\/Encrypt\s+\d+\s+\d+\s+R/u.test(text)) throw new Error('The PDF is encrypted');
  if (text.includes('/EmbeddedFile')) throw new Error('The PDF holds another file');
  const root = [...text.matchAll(/\/Root\s+(\d+)\s+\d+\s+R/gu)].at(-1)?.[1];
  if (root === undefined) throw new Error('The PDF names no catalog');
  const objects = await readObjects(bytes, text);
  const pages = first(objects.get(Number(root)), /\/Pages\s+(\d+)\s+\d+\s+R/u, 'page tree');
  const count = first(objects.get(pages), /\/Count\s+(\d+)(?!\d|\s+\d+\s+R)/u, 'page count');
  if (count === 0) throw new Error('The PDF has no pages');
  return count;
}
