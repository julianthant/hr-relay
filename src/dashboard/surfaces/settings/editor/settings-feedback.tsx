import { dsText } from "../../../ds/theme/tokens.js";
import type { SettingsSaveState } from "./settings-attempt-model.js";
export function SettingsSaveFeedback({ save, restartRequired = false }: { save: SettingsSaveState; restartRequired?: boolean }) {
  if (save.state !== "applied") return null;
  return <span role="status" className={dsText.meta}>{save.replayed ? "Already saved" : "Saved"}{restartRequired ? " · Restart required" : ""}</span>;
}
