import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { workerBootstrapEnvironment } from "../../../models/config/secrets.js";
import { windowsObserverPolicyPrelude } from "../windows-observer-policy.js";

// On POSIX, closing any descriptor for a file releases the process's POSIX locks on that file.
const copySnapshotScript = `
const { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } = require("node:fs");
const destinationPath = process.argv[1];
const sources = JSON.parse(process.argv[2]);
const identity = stats => [stats.dev, stats.ino, stats.mode, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");
const inspect = path => {
  try {
    const stats = lstatSync(path, { bigint: true });
    if (!stats.isFile() || ${process.platform === "win32" ? 'stats.nlink !== 1n || privatePathRejects(path, stats, "group-write")' : "stats.isSymbolicLink()"}) throw new Error("authority-readonly-source-unsafe");
    return stats;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
};
const assertUnchanged = () => {
  for (const source of sources) {
    const current = inspect(source.path);
    if ((current === undefined ? null : identity(current)) !== source.expected
      || source.descriptor !== undefined && identity(fstatSync(source.descriptor, { bigint: true })) !== source.expected) {
      throw new Error("authority-readonly-source-changed");
    }
  }
};
try {
  try {
    assertUnchanged();
    for (const source of sources) {
      if (source.expected === null) continue;
      source.descriptor = openSync(source.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      source.stats = fstatSync(source.descriptor, { bigint: true });
      if (identity(source.stats) !== source.expected) throw new Error("authority-readonly-source-changed");
    }
    assertUnchanged();
    const chunk = Buffer.alloc(64 * 1024);
    for (const source of sources) {
      if (source.descriptor === undefined || source.suffix === "-shm" || source.suffix === "-journal") continue;
      const destination = openSync(destinationPath + source.suffix, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        let total = 0n;
        for (;;) {
          const length = readSync(source.descriptor, chunk, 0, chunk.length, null);
          if (length === 0) break;
          total += BigInt(length);
          if (total > source.stats.size) throw new Error("authority-readonly-source-changed");
          let offset = 0;
          while (offset < length) {
            const written = writeSync(destination, chunk, offset, length - offset);
            if (written === 0) throw new Error("authority-readonly-snapshot-write-stalled");
            offset += written;
          }
        }
        if (total !== source.stats.size) throw new Error("authority-readonly-source-changed");
      } finally { closeSync(destination); }
    }
    assertUnchanged();
  } finally {
    for (const source of sources) if (source.descriptor !== undefined) closeSync(source.descriptor);
  }
  process.stdout.write("copied");
} catch (error) {
  process.stdout.write(JSON.stringify({ message: error.message, ...(typeof error.code === "string" ? { code: error.code } : {}) }));
  process.exitCode = 1;
}
`;

type AuthorityFileCopy = Readonly<{
  path: string;
  sources: readonly Readonly<{ path: string; suffix: string; expected: string | null }>[];
}>;
export type AuthorityFileCopyResult = Pick<SpawnSyncReturns<string>, "status" | "signal" | "stdout" | "error">;

const OUTPUT_LIMIT = 64 * 1024;

function copyArguments({ path, sources }: AuthorityFileCopy): string[] {
  const script = process.platform === "win32" ? windowsObserverPolicyPrelude("snapshot") + copySnapshotScript : copySnapshotScript;
  return ["--input-type=commonjs", "-e", script, path, JSON.stringify(sources)];
}

export function copyAuthorityFilesSync(copy: AuthorityFileCopy): AuthorityFileCopyResult {
  return spawnSync(process.execPath, copyArguments(copy), { encoding: "utf8", maxBuffer: OUTPUT_LIMIT, env: workerBootstrapEnvironment() });
}

const backupImageScript = `
const { DatabaseSync, backup } = require("node:sqlite");
const { closeSync, openSync } = require("node:fs");
const [sourcePath, destinationPath] = process.argv.slice(1);
process.umask(0o077);
closeSync(openSync(destinationPath, "wx", 0o600));
const source = new DatabaseSync(sourcePath, { readOnly: true });
backup(source, destinationPath, { rate: 2147483647 }).then(pages => {
  source.close();
  process.stdout.write(String(pages));
}, error => {
  process.stdout.write(JSON.stringify({ message: error.message }));
  process.exitCode = 1;
});
`;

export function backupAuthorityImageSync(sourcePath: string, destinationPath: string): AuthorityFileCopyResult {
  const script = process.platform === "win32" ? windowsObserverPolicyPrelude("snapshot") + backupImageScript : backupImageScript;
  return spawnSync(process.execPath, ["--input-type=commonjs", "-e", script, sourcePath, destinationPath],
    { encoding: "utf8", maxBuffer: OUTPUT_LIMIT, env: workerBootstrapEnvironment() });
}

export function copyAuthorityFiles(copy: AuthorityFileCopy, signal?: AbortSignal): Promise<AuthorityFileCopyResult> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, copyArguments(copy), {
      stdio: ["ignore", "pipe", "ignore"], env: workerBootstrapEnvironment(), signal,
    });
    let output = "", error: Error | undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (error !== undefined) return;
      output += chunk;
      if (Buffer.byteLength(output) <= OUTPUT_LIMIT) return;
      error = new Error("authority-readonly-copy-output-exceeded");
      child.kill();
    });
    child.once("error", (cause: Error) => { error ??= cause; });
    child.once("close", (status, closedSignal) => resolve({ status, signal: closedSignal, stdout: output, error }));
  });
}
