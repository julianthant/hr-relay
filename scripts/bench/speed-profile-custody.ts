import { startOperatorTiming } from "./profile-launch.js";

const resource = "timing-window-mac2";
const refusal = `speed-profile-custody-required: ${resource}`;

export function verifySpeedCustody(platform = process.platform): void {
  if (platform !== "darwin") throw new Error(refusal);
  let receipt: string;
  try {
    receipt = startOperatorTiming(resource);
  } catch { throw new Error(refusal); }
  if (receipt.trim() !== `${resource} measurement started`) throw new Error(refusal);
}
