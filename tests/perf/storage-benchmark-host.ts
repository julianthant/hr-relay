import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { cpus, hostname, tmpdir, totalmem } from "node:os";

export function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function probe(command: string, args: readonly string[]): string {
  try {
    return execFileSync(command, args, { encoding: "utf8" });
  } catch (error) {
    throw new Error(`the disk probe \`${command} ${args.join(" ")}\` failed; the baseline must name the disk it ran on`, { cause: error });
  }
}

function field(output: string, name: string, source: string): string {
  const value = new RegExp(`^\\s*${name}:\\s*(.+)$`, "mu").exec(output)?.[1]?.trim();
  if (value === undefined || value === "") throw new Error(`\`${source}\` reported no ${name}`);
  return value;
}

function disk(): string {
  const volume = probe("df", ["-P", realpathSync(tmpdir())]).trim().split("\n").at(-1)?.split(/\s+/u)[0];
  if (volume === undefined || !volume.startsWith("/dev/")) throw new Error(`\`df -P\` named no device for ${tmpdir()}`);
  if (process.platform !== "darwin") return volume;
  const info = probe("diskutil", ["info", volume]);
  const store = field(info, "APFS Physical Store", `diskutil info ${volume}`).replace(/s\d+$/u, "");
  const media = field(probe("diskutil", ["info", store]), "Device / Media Name", `diskutil info ${store}`);
  return `${media} (${field(info, "File System Personality", `diskutil info ${volume}`)}, solid state ${field(info, "Solid State", `diskutil info ${volume}`)})`;
}

export function checkout() {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const trackedTreeClean = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim() === "";
  return { commit, trackedTreeClean };
}

export function machine() {
  const cpu = cpus();
  if (cpu[0] === undefined) throw new Error("os.cpus() reported no CPU");
  return { host: hostname(), cpu: cpu[0].model, cores: cpu.length, memoryGb: round(totalmem() / 1024 ** 3),
    node: process.version, platform: `${process.platform}-${process.arch}`, disk: disk() };
}
