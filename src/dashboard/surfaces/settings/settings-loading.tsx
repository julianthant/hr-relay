import { FormGroup } from "../../ds/ui.js";
import { GeneralSkeleton, LoadingRegion, SettingsLoadingLayout, SettingsRowsSkeleton } from "../shared/loading/loading.js";

const PERFORMANCE_LOADING = [
  { title: "Navigation", rows: 3, singleLine: [0, 2] },
  { title: "Work", rows: 3, singleLine: [1, 2] },
  { title: "Sign-in & Duo", rows: 4, singleLine: [2, 3] },
  { title: "Additional limits", rows: 4 },
];

const ACCOUNT_LOADING = ["UCSD sign-in", "Workflow configuration"];

export function SettingsSectionSkeleton({ section, contentOnly = false }: { section: "general" | "performance" | "credentials"; contentOnly?: boolean }) {
  if (section === "general") return <GeneralSkeleton contentOnly={contentOnly} />;
  if (section === "credentials" && contentOnly) return <LoadingRegion label="Loading UCSD sign-in" className="settings-compact-form">
    <FormGroup label="UCSD sign-in loading"><SettingsRowsSkeleton rows={2} singleLine={[0, 1]} /></FormGroup>
  </LoadingRegion>;
  const title = section === "performance" ? "Performance" : "Account";
  const groups = section === "performance" ? PERFORMANCE_LOADING : ACCOUNT_LOADING.map(label => ({ title: label, rows: 2 }));
  return <SettingsLoadingLayout section={section} title={title} groups={groups} contentOnly={contentOnly} />;
}
