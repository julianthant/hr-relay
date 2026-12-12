export function middleTruncatePath(path: string, max = 30): string {
  return path.length <= max ? path : `${path.slice(0, 13)}…${path.slice(-(max - 16))}`;
}
