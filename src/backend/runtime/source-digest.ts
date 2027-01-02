import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

export function filesUnder(root: string, into: string[]): void {
  const info = lstatSync(root);
  if (!info.isDirectory()) throw new Error(`build input is not a directory: ${root}`);
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) filesUnder(path, into);
    else if (entry.isFile()) into.push(path);
    else throw new Error(`build input contains an unsafe entry: ${relative(root, path)}`);
  }
}

export function digestFiles(base: string, files: readonly string[], scanTypeScript?: (file: string, text: string) => void): string {
  const hash = createHash("sha256");
  for (const file of files) {
    const bytes = readFileSync(file);
    if (scanTypeScript && /\.[cm]?tsx?$/u.test(file)) scanTypeScript(file, bytes.toString("utf8"));
    hash.update(relative(base, file).split(sep).join("/"));
    hash.update("\0");
    hash.update(createHash("sha256").update(bytes).digest("hex"));
    hash.update("\n");
  }
  return hash.digest("hex");
}
