import { ASSISTANT_FAILURES } from '../../../models/dashboard/assistant.js';
import { pdfPageCount } from './assistant-pdf-pages.js';

export type FilePreview = Readonly<{ thumbnail?: string; detail: string }>;
export type FileProblem = Readonly<{ words: string; retry: boolean; missing?: true }>;

const TAIL = 12;
const THUMBNAIL_PIXELS = 128;
const PICTURE = /\.(png|jpe?g|webp|gif|heic)$/iu;
const SHEET = /\.(xls[xm]?|csv|tsv)$/iu;
const PDF = /\.pdf$/iu;
export const FILE_MISSING = 'File not found';
export const FILE_UNREADABLE = 'Could not read the file. Attach it again.';
const PROBLEMS: ReadonlyMap<string, string> = new Map([
  [ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED, 'Type not supported'],
  [ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_TOO_LARGE, 'Too large'],
  [ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_INVALID, 'Damaged file'],
  [FILE_UNREADABLE, 'Could not read the file'],
  [ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_STORAGE_LIMIT, 'Chat storage is full'],
]);

export class FileNotSent extends Error {
  constructor(readonly fileId: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Could not send the file.', { cause });
  }
}

export const isPicture = (name: string) => PICTURE.test(name);
export const isSheet = (name: string) => SHEET.test(name);
export const fileType = (name: string) => /\.([a-z\d]{1,5})$/iu.exec(name)?.[1].toUpperCase();

export function nameParts(name: string): readonly [start: string, end: string] {
  const letters = [...name];
  if (letters.length <= TAIL * 2) return [name, ''];
  return [letters.slice(0, -TAIL).join(''), letters.slice(-TAIL).join('')];
}

export function fileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const [amount, unit] = bytes < 1_000_000 ? [bytes / 1000, 'kB'] : [bytes / 1_000_000, 'MB'];
  return `${amount < 10 ? Number(amount.toFixed(1)) : Math.round(amount)} ${unit}`;
}

async function pictureThumbnail(file: File): Promise<string> {
  const picture = await createImageBitmap(file);
  const { width, height } = picture, side = Math.min(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = THUMBNAIL_PIXELS;
  canvas.height = THUMBNAIL_PIXELS;
  canvas.getContext('2d')?.drawImage(picture, (width - side) / 2, (height - side) / 2, side, side, 0, 0, THUMBNAIL_PIXELS, THUMBNAIL_PIXELS);
  picture.close();
  return canvas.toDataURL('image/webp', 0.8);
}

async function pdfPages(file: File): Promise<string> {
  const pages = await pdfPageCount(new Uint8Array(await file.arrayBuffer()));
  return pages === 1 ? '1 page' : `${pages} pages`;
}

export async function filePreview(file: File): Promise<FilePreview> {
  const size = { detail: fileSize(file.size) };
  if (isPicture(file.name)) {
    const [thumbnail] = await Promise.allSettled([pictureThumbnail(file)]);
    return thumbnail.status === 'fulfilled' ? { ...size, thumbnail: thumbnail.value } : size;
  }
  if (!PDF.test(file.name)) return size;
  const [pages] = await Promise.allSettled([pdfPages(file)]);
  return pages.status === 'fulfilled' ? { detail: pages.value } : size;
}

export function fileProblem(cause: unknown): FileProblem {
  if (cause instanceof FileNotSent && cause.message === FILE_MISSING) return { words: FILE_MISSING, retry: false, missing: true };
  const words = cause instanceof Error ? PROBLEMS.get(cause.message) : undefined;
  if (words !== undefined) return { words, retry: false };
  return { words: cause instanceof FileNotSent ? 'Could not upload the file' : 'Could not read the file', retry: true };
}
