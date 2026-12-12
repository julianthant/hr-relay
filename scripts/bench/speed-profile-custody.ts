import { execFileSync } from "node:child_process";

const resource = "timing-window-mac2";
const refusal = `speed-profile-custody-required: ${resource}`;

export function verifySpeedCustody(platform = process.platform): void {
  if (platform !== "darwin") throw new Error(refusal);
  let receipt: string;
  try {
    receipt = execFileSync("fleet", ["custody", "started", resource, "--operator"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
    });
  } catch { throw new Error(refusal); }
  if (receipt.trim() !== `${resource} measurement started`) throw new Error(refusal);
}
