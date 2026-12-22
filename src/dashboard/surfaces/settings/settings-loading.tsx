import { BodySection, FormGroup, PageHeading, Skeleton } from "../../ds/ui.js";
import { LoadingRegion, SettingsRowsSkeleton } from "../shared/loading/loading.js";
import { GENERAL_RUN_GROUPS } from "./general/general-groups-model.js";
import { routeLoadingGroups } from "./routes/settings-routes-model.js";

const APP_LOADING = { title: "App", rows: 4, singleLine: [0, 1, 2, 3] };

function generalLoadingGroups(contentOnly: boolean) {
  const assistant = contentOnly ? [] : [{ title: "Assistant", rows: 4, singleLine: [] as number[] }];
  const runs = GENERAL_RUN_GROUPS.map(group => ({ title: group.title, rows: group.rows.length, singleLine: group.rows.map((_, row) => row) }));
  return [...assistant, APP_LOADING, ...runs];
}

const PERFORMANCE_LOADING = [{ title: "Navigation", rows: 3 }, { title: "Work", rows: 3 }, { title: "Sign-in & Duo", rows: 4 }, { title: "Additional limits", rows: 4 }];

const ACCOUNT_LOADING = [["UCPath sign-in"], ["Workflow configuration", "Used on filed forms."]];

export function SettingsSectionSkeleton({ section, contentOnly = false }: { section: string; contentOnly?: boolean }) {
  const copy = section === "general" ? { title: "General", description: "Assistant, app, run, and notification preferences." }
    : section === "performance" ? { title: "Performance" }
    : section === "routes" ? { title: "Routes", description: "Production addresses" }
    : { title: "Account", description: "Sign-in details and protected workflow configuration." };
  return <section className="settings-compact-page" data-settings-loading={section}>
    {!contentOnly && <PageHeading {...copy} />}
    <LoadingRegion label={`Loading ${copy.title.toLowerCase()}`} className="settings-compact-form">
      <div className="ds-body-stack">
        {section === "general" ? <>
          {generalLoadingGroups(contentOnly).map(group => <BodySection key={group.title} title={group.title}>
            <FormGroup label={`${group.title} loading`}>
              <SettingsRowsSkeleton rows={group.rows} singleLine={group.singleLine} />
            </FormGroup>
          </BodySection>)}
        </> : section === "performance" ? <>
          {PERFORMANCE_LOADING.map(group => <BodySection key={group.title} title={group.title}>
            <FormGroup label={`${group.title} loading`}>
              <SettingsRowsSkeleton rows={group.rows} presentation={group.title === "Additional limits" ? "disclosure" : "field"} />
            </FormGroup>
          </BodySection>)}
        </> : section === "routes" ? <>
          <Skeleton className="mb-[var(--ds-space-section)] h-[var(--ds-h-body-control)]" />
          {routeLoadingGroups().map(group => <BodySection key={group.title} title={<span className="routes-section-heading"><span>{group.title}</span><span>{group.rows} {group.rows === 1 ? "URL" : "URLs"}</span></span>} description={group.description}><FormGroup label={`${group.title} routes loading`}><SettingsRowsSkeleton rows={group.rows} wide /></FormGroup></BodySection>)}
        </> : <>
          {ACCOUNT_LOADING.map(([title, description]) => <BodySection key={title} title={title} description={description}>
            <FormGroup label={`${title} loading`}>
              <SettingsRowsSkeleton rows={2} presentation="field" />
            </FormGroup>
          </BodySection>)}
        </>}
      </div>
    </LoadingRegion>
  </section>;
}
