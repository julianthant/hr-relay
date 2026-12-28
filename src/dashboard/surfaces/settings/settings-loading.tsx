import "./settings-data.css";
import "./hub-settings.css";
import { createContext, useContext, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { SkeletonWaitContext, useSkeletonWait } from "../../ds/primitives/skeleton-wait-model.js";
import { BodySection, DsBodyScope, FormGroup, PageHeading, ResultRow } from "../../ds/ui.js";
import { DashboardAccessContext } from "../../state/client-context-model.js";
import { ChatGptAccountContext, useAssistantAccess } from "./general/chatgpt-account-model.js";
import { LoadingRegion, SettingsRowsSkeleton } from "../shared/loading/loading.js";
import { GENERAL_RUN_GROUPS } from "./general/general-groups-model.js";

const GeneralWait = createContext<boolean | undefined>(undefined);

export function GeneralOpening({ active, children }: { active: boolean; children: ReactNode }) {
  const waiting = useSkeletonWait(active);
  return <GeneralWait.Provider value={active ? waiting : undefined}>{children}</GeneralWait.Provider>;
}

function AssistantLoading() {
  const port = useContext(ChatGptAccountContext);
  const access = useAssistantAccess(port, useContext(DashboardAccessContext) === "installed");
  const usesKey = access?.mode === "api-key";
  const warning = access?.apiKeyProblem && <span className="flex items-start gap-1.5">
    <span className="mt-0.5 size-3.5 shrink-0" />
    <span className="min-w-0 [overflow-wrap:anywhere]">{usesKey ? ERROR_CATALOG[access.apiKeyProblem].text : "Relay cannot use the API key file or its folder"}</span>
  </span>;
  return <BodySection title="Assistant" className="invisible">
    <FormGroup label="Assistant">
      {access !== undefined && <div className="settings-compact-row"><ResultRow label="Connection" description={!usesKey && warning} value={null} /></div>}
      <div className="settings-compact-row"><ResultRow label={usesKey ? "API key" : "ChatGPT"} description={usesKey && warning} value={null} /></div>
      <div className="settings-compact-row"><ResultRow label="Full access" value={null} /></div>
    </FormGroup>
  </BodySection>;
}

export function GeneralCodeLoading({ focus }: { focus: RefObject<"content" | "preserve" | undefined> }) {
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = content.current;
    const initial = document.activeElement;
    focus.current = undefined;
    return () => {
      if (node && document.activeElement === node) focus.current = "content";
      else if (document.activeElement !== initial) focus.current = "preserve";
    };
  }, [focus]);
  return <div className="settings-takeover ml-[var(--ds-sidebar-width)] flex min-h-0 flex-1">
    <div id="dashboard-settings-content" ref={content} tabIndex={-1} onFocus={() => { focus.current = "preserve"; }}
      className="settings-content min-w-0 flex-1 overflow-y-auto">
      <DsBodyScope className="settings-tab-body">
        <section className="settings-compact-page">
          <PageHeading title="General" />
          <AssistantLoading />
          <SettingsSectionSkeleton section="general" contentOnly />
        </section>
      </DsBodyScope>
    </div>
  </div>;
}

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
  const waiting = useContext(GeneralWait);
  if (section === "credentials" && contentOnly) return <LoadingRegion label="Loading UCSD sign-in" className="settings-compact-form">
    <FormGroup label="UCSD sign-in loading"><SettingsRowsSkeleton rows={2} singleLine={[0, 1]} /></FormGroup>
  </LoadingRegion>;
  const title = section === "general" ? "General" : section === "performance" ? "Performance" : "Account";
  const groups: readonly { title: string; rows: number; singleLine?: readonly number[] }[] = section === "general" ? generalLoadingGroups(contentOnly)
    : section === "performance" ? PERFORMANCE_LOADING : ACCOUNT_LOADING.map(label => ({ title: label, rows: 2 }));
  const layout = <section className="settings-compact-page" data-settings-loading={section}>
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
  return section === "general" ? <SkeletonWaitContext.Provider value={waiting}>{layout}</SkeletonWaitContext.Provider> : layout;
}
