import writeXlsxFile, { type Sheet } from "write-excel-file/node";

const ZIP_LOCAL_FILE_HEADER = 0x0403_4b50;
const ZIP_CENTRAL_DIRECTORY_HEADER = 0x0201_4b50;
const ZIP_END_OF_CENTRAL_DIRECTORY = 0x0605_4b50;
const ZIP_FIXED_DOS_TIME = 0;
const ZIP_FIXED_DOS_DATE = 0x0021;

function zipDirectory(output: Buffer) {
  const minimumEnd = 22;
  const maximumComment = 65_535;
  let endOffset = -1;
  for (
    let candidate = output.byteLength - minimumEnd;
    candidate >= Math.max(0, output.byteLength - minimumEnd - maximumComment);
    candidate -= 1
  ) {
    if (output.readUInt32LE(candidate) === ZIP_END_OF_CENTRAL_DIRECTORY
      && candidate + minimumEnd + output.readUInt16LE(candidate + 20) === output.byteLength) {
      endOffset = candidate;
      break;
    }
  }
  if (endOffset < 0) throw new Error("operator XLSX writer returned bytes without one ZIP directory end");
  if (output.readUInt16LE(endOffset + 4) !== 0 || output.readUInt16LE(endOffset + 6) !== 0) {
    throw new Error("operator XLSX writer returned an unsupported multidisk ZIP archive");
  }
  const entryCount = output.readUInt16LE(endOffset + 10);
  const directorySize = output.readUInt32LE(endOffset + 12);
  const directoryOffset = output.readUInt32LE(endOffset + 16);
  if (entryCount === 0xffff || directorySize === 0xffff_ffff || directoryOffset === 0xffff_ffff) {
    throw new Error("operator XLSX writer returned an unsupported ZIP64 archive");
  }
  return { directoryOffset, directorySize, entryCount, endOffset };
}

function normalizeXlsxArchiveTimestamps(input: Buffer): Buffer {
  const output = Buffer.from(input);
  const { directoryOffset, directorySize, entryCount, endOffset } = zipDirectory(output);
  let centralOffset = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (centralOffset + 46 > endOffset
      || output.readUInt32LE(centralOffset) !== ZIP_CENTRAL_DIRECTORY_HEADER) {
      throw new Error(`operator XLSX ZIP central entry ${String(index)} is malformed`);
    }
    const nameLength = output.readUInt16LE(centralOffset + 28);
    const extraLength = output.readUInt16LE(centralOffset + 30);
    const commentLength = output.readUInt16LE(centralOffset + 32);
    const localOffset = output.readUInt32LE(centralOffset + 42);
    if (localOffset === 0xffff_ffff
      || localOffset + 30 > directoryOffset
      || output.readUInt32LE(localOffset) !== ZIP_LOCAL_FILE_HEADER) {
      throw new Error(`operator XLSX ZIP local entry ${String(index)} is malformed`);
    }
    output.writeUInt16LE(ZIP_FIXED_DOS_TIME, centralOffset + 12);
    output.writeUInt16LE(ZIP_FIXED_DOS_DATE, centralOffset + 14);
    output.writeUInt16LE(ZIP_FIXED_DOS_TIME, localOffset + 10);
    output.writeUInt16LE(ZIP_FIXED_DOS_DATE, localOffset + 12);
    centralOffset += 46 + nameLength + extraLength + commentLength;
  }
  if (centralOffset !== directoryOffset + directorySize || centralOffset !== endOffset) {
    throw new Error("operator XLSX ZIP central directory size does not match its entries");
  }
  return output;
}

export async function writeOperatorXlsx(sheets: readonly Sheet<Buffer>[]): Promise<Buffer> {
  const output: unknown = await writeXlsxFile([...sheets]).toBuffer();
  if (!Buffer.isBuffer(output)) throw new Error("operator XLSX writer returned non-Buffer bytes");
  return normalizeXlsxArchiveTimestamps(output);
}
