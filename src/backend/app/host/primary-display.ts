
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { HostPrimaryDisplayObservation } from "../../../models/config/host-display.js";

export type HostCommandRunner = (file: string, args: readonly string[]) => string;
type AsyncHostCommandRunner = (file: string, args: readonly string[]) => Promise<string>;

function isCommandMissing(error: unknown): boolean {
  return error instanceof Error && Reflect.get(error, "code") === "ENOENT";
}

const HOST_COMMAND_OPTIONS = { encoding: "utf8", timeout: 20_000, windowsHide: true } as const;

const runHostCommand: HostCommandRunner = (file, args) =>
  execFileSync(file, [...args], { ...HOST_COMMAND_OPTIONS, stdio: ["ignore", "pipe", "pipe"] });

const execFileAsync = promisify(execFile);
const runHostCommandAsync: AsyncHostCommandRunner = async (file, args) =>
  (await execFileAsync(file, [...args], HOST_COMMAND_OPTIONS)).stdout;

const DIMENSIONS = /^(\d{2,5})\s*x\s*(\d{2,5})(?:\s|$)/u;

function dimensions(text: string, tool: string): Readonly<{ screenWidth: number; screenHeight: number }> {
  const match = DIMENSIONS.exec(text.trim());
  if (match === null) throw new Error(`${tool} reported a display resolution in an unrecognized shape`);
  return { screenWidth: Number(match[1]), screenHeight: Number(match[2]) };
}

const SystemProfilerDisplaySchema = z.looseObject({
  _spdisplays_resolution: z.string().optional(),
  spdisplays_main: z.string().optional(),
});
const SystemProfilerSchema = z.looseObject({
  SPDisplaysDataType: z.array(z.looseObject({
    spdisplays_ndrvs: z.array(SystemProfilerDisplaySchema).optional(),
  })),
});

function readDarwin(raw: string): HostPrimaryDisplayObservation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error("system_profiler did not return JSON", { cause: error });
  }
  const report = SystemProfilerSchema.parse(parsed);
  const displays = report.SPDisplaysDataType.flatMap((adapter) => adapter.spdisplays_ndrvs ?? []);
  if (displays.length === 0) return { state: "unavailable", reason: "no-display" };
  const main = displays.filter((display) => display.spdisplays_main === "spdisplays_yes");
  const chosen = main.length === 1 ? main[0] : displays.length === 1 ? displays[0] : undefined;
  if (chosen === undefined) {
    throw new Error(
      `system_profiler reported ${String(displays.length)} displays with ${String(main.length)} marked main; the primary display is ambiguous`,
    );
  }
  if (chosen._spdisplays_resolution === undefined) {
    throw new Error("system_profiler reported the main display without a resolution");
  }
  return { state: "detected", ...dimensions(chosen._spdisplays_resolution, "system_profiler"), source: "system_profiler" };
}

function readLinux(raw: string): HostPrimaryDisplayObservation {
  const primary = raw.split("\n").find((line) => / connected primary /u.test(line));
  if (primary === undefined) return { state: "unavailable", reason: "no-display" };
  const geometry = /\s(\d{2,5})x(\d{2,5})\+\d+\+\d+/u.exec(primary);
  if (geometry === null) throw new Error("xrandr reported the primary output without a current mode");
  return { state: "detected", screenWidth: Number(geometry[1]), screenHeight: Number(geometry[2]), source: "xrandr" };
}

type DisplayCommand = Readonly<{
  file: string;
  args: readonly string[];
  read(raw: string): HostPrimaryDisplayObservation;
  failed(error: unknown): HostPrimaryDisplayObservation;
}>;

const rethrow = (error: unknown): never => { throw error; };

const DISPLAY_COMMANDS: Readonly<Partial<Record<NodeJS.Platform, DisplayCommand>>> = Object.freeze({
  darwin: Object.freeze({ file: "system_profiler", args: Object.freeze(["SPDisplaysDataType", "-json"]), read: readDarwin, failed: rethrow }),
  win32: Object.freeze({
    file: "powershell.exe",
    args: Object.freeze([
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Add-Type -AssemblyName System.Windows.Forms; $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; Write-Output (\"{0}x{1}\" -f $b.Width, $b.Height)",
    ]),
    read: (raw: string): HostPrimaryDisplayObservation => ({ state: "detected", ...dimensions(raw, "powershell"), source: "powershell" }),
    failed: rethrow,
  }),
  linux: Object.freeze({
    file: "xrandr",
    args: Object.freeze(["--current"]),
    read: readLinux,
    failed: (error: unknown): HostPrimaryDisplayObservation => ({ state: "unavailable", reason: isCommandMissing(error) ? "probe-missing" : "no-display" }),
  }),
});

const UNSUPPORTED: HostPrimaryDisplayObservation = Object.freeze({ state: "unavailable", reason: "unsupported-platform" });

export function probePrimaryDisplay(
  platform: NodeJS.Platform = process.platform,
  run: HostCommandRunner = runHostCommand,
): HostPrimaryDisplayObservation {
  const command = DISPLAY_COMMANDS[platform];
  if (command === undefined) return UNSUPPORTED;
  let raw: string;
  try { raw = run(command.file, command.args); } catch (error) { return command.failed(error); }
  return command.read(raw);
}

export async function probePrimaryDisplayAsync(
  platform: NodeJS.Platform = process.platform,
  run: AsyncHostCommandRunner = runHostCommandAsync,
): Promise<HostPrimaryDisplayObservation> {
  const command = DISPLAY_COMMANDS[platform];
  if (command === undefined) return UNSUPPORTED;
  let raw: string;
  try { raw = await run(command.file, command.args); } catch (error) { return command.failed(error); }
  return command.read(raw);
}
