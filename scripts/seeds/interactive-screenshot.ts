import { crc32, deflateSync } from "node:zlib";

const WIDTH = 1280;
const HEIGHT = 720;
const PAGE = 0;
const HEADER = 1;
const CARD = 2;
const LINE = 3;
const PALETTE = Buffer.from([0xf4, 0xf5, 0xf7, 0x1f, 0x2a, 0x44, 0xff, 0xff, 0xff, 0xd5, 0xd9, 0xe0]);

function shade(x: number, y: number): number {
  if (y < 64) return HEADER;
  if (x < 160 || x >= 1120 || y < 120 || y >= 640) return PAGE;
  const onLine = y >= 160 && y < 600 && (y - 160) % 64 < 14 && x >= 200 && x < 820;
  return onLine ? LINE : CARD;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const framed = Buffer.alloc(body.length + 8);
  framed.writeUInt32BE(data.length, 0);
  body.copy(framed, 4);
  framed.writeUInt32BE(crc32(body), body.length + 4);
  return framed;
}

export function sampleScreenshot(): Readonly<{ bytes: Uint8Array; width: number; height: number }> {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  header.set([8, 3], 8);
  const rows = Buffer.alloc((WIDTH + 1) * HEIGHT);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) rows[y * (WIDTH + 1) + x + 1] = shade(x, y);
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const bytes = Buffer.concat([
    signature, chunk("IHDR", header), chunk("PLTE", PALETTE), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
  ]);
  return { bytes: new Uint8Array(bytes), width: WIDTH, height: HEIGHT };
}
