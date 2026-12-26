import { BodySection, FormGroup, PageHeading } from "../../ds/ui.js";
import { LoadingRegion, SettingsRowsSkeleton } from "../shared/loading/loading.js";
import { GENERAL_RUN_GROUPS } from "./general/general-groups-model.js";

const APP_LOADING = { title: "App", rows: 4, singleLine: [0, 1, 2, 3] };

function generalLoadingGroups(contentOnly: boolean) {
  const assistant = contentOnly ? [] : [{ title: "Assistant", rows: 4, singleLine: [] as number[] }];
  const runs = GENERAL_RUN_GROUPS.map(group => ({ title: group.title, rows: group.rows.length, singleLine: group.rows.map((_, row) => row) }));
  return [...assistant, APP_LOADING, ...runs];
}

const PERFORMANCE_LOADING = [
  { title: "Navigation", rows: 3, singleLine: [0, 2] },
  { title: "Work", rows: 3, singleLine: [1, 2] },
  { title: "Sign-in & Duo", rows: 4, singleLine: [2, 3] },
  { title: "Additional limits", rows: 4 },
];

const ACCOUNT_LOADING = ["UCSD sign-in", "Workflow configuration"];

export function SettingsSectionSkeleton({ section, contentOnly = false }: { section: "general" | "performance" | "credentials"; contentOnly?: boolean }) {
  if (section === "credentials" && contentOnly) return <LoadingRegion label="Loading UCSD sign-in" className="settings-compact-form">
    <FormGroup label="UCSD sign-in loading"><SettingsRowsSkeleton rows={2} singleLine={[0, 1]} /></FormGroup>
  </LoadingRegion>;
  const title = section === "general" ? "General" : section === "performance" ? "Performance" : "Account";
  const groups: readonly { title: string; rows: number; singleLine?: readonly number[] }[] = section === "general" ? generalLoadingGroups(contentOnly)
    : section === "performance" ? PERFORMANCE_LOADING : ACCOUNT_LOADING.map(label => ({ title: label, rows: 2 }));
  return <section className="settings-compact-page" data-settings-loading={section}>
    {!contentOnly && <PageHeading title={title} />}
    <LoadingRegion label={`Loading ${title.toLowerCase()}`} className="settings-compact-form">
      <div className="ds-body-stack">
        {groups.map(group => <BodySection key={group.title} title={group.title}>
          <FormGroup label={`${group.title} loading`}>
            <SettingsRowsSkeleton rows={group.rows} singleLine={group.singleLine ?? []}
              presentation={group.title === "Additional limits" ? "disclosure" : "field"} />
          </FormGroup>
        </BodySection>)}
      </div>
    </LoadingRegion>
  </section>;
}
