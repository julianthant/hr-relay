import { cn } from "../../lib/class-names.js";
import { Panel, PanelBody, PanelHeader } from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";
import { Section } from "./section.js";

/* ----------------------------------------------------------- Foundations */

const TYPE_SPECIMENS: { name: string; cls: string }[] = [
  { name: "display · 20px", cls: dsText.display },
  { name: "section · 16px", cls: dsText.section },
  { name: "title · 14px", cls: dsText.title },
  { name: "ui · 13px", cls: dsText.ui },
  { name: "body · 12px", cls: dsText.body },
  { name: "meta · 11px", cls: dsText.meta },
  { name: "micro · 10px", cls: dsText.micro },
];

const SURFACES: { cssVar: string; cls: string; use: string }[] = [
  { cssVar: "--ds-surface-page", cls: "bg-[var(--ds-surface-page)]", use: "page" },
  { cssVar: "--ds-surface-1", cls: "bg-[var(--ds-surface-1)]", use: "panels, cards" },
  { cssVar: "--ds-surface-2", cls: "bg-[var(--ds-surface-2)]", use: "wells, table head" },
  { cssVar: "--ds-surface-3", cls: "bg-[var(--ds-surface-3)]", use: "hover, selected" },
  { cssVar: "--ds-surface-overlay", cls: "bg-[var(--ds-surface-overlay)]", use: "dialogs, menus" },
];

const ELEVATIONS: { cls: string; name: string }[] = [
  { cls: "", name: "0 · flat" },
  { cls: "ds-elev-1", name: "1 · raised" },
  { cls: "ds-elev-2", name: "2 · menu" },
  { cls: "ds-elev-3", name: "3 · modal" },
];

export function FoundationsSection() {
  return (
    <Section
      id="foundations"
      title="Foundations"
      note="Seven type sizes, one 8px space rhythm, five surfaces, three elevations, one focus ring. If a value you need is missing, add a design token — do not write a literal."
    >
      <div className="grid grid-cols-2 gap-[var(--ds-space-loose)]">
        <Panel variant="card">
          <PanelHeader variant="card">
            <span className={cn(dsText.title, "font-semibold")}>Type scale</span>
          </PanelHeader>
          <PanelBody variant="card" className="flex flex-col gap-[var(--ds-space-base)]">
            {TYPE_SPECIMENS.map((item) => (
              <div key={item.name} className="flex items-baseline gap-[var(--ds-space-cozy)]">
                <span className={cn(item.cls, "min-w-0 flex-1 truncate")}>
                  Separations · Alvarez, Marisol
                </span>
                <span className={cn(dsText.micro, "shrink-0 text-[color:var(--ds-fg-faint)]")}>
                  {item.name}
                </span>
              </div>
            ))}
          </PanelBody>
        </Panel>

        <div className="flex flex-col gap-[var(--ds-space-cozy)]">
          <Panel variant="card">
            <PanelHeader variant="card">
              <span className={cn(dsText.title, "font-semibold")}>Surfaces</span>
            </PanelHeader>
            <PanelBody variant="card" className="flex flex-col gap-[var(--ds-space-tight)]">
              {SURFACES.map((surface) => (
                <div key={surface.cssVar} className="flex items-center gap-[var(--ds-space-base)]">
                  <span
                    className={cn(
                      "size-6 shrink-0 rounded-[var(--ds-radius-sm)] border border-[color:var(--ds-border)]",
                      surface.cls,
                    )}
                  />
                  <span className={cn(dsText.meta, dsText.nums, "min-w-0 flex-1 truncate")}>
                    {surface.cssVar}
                  </span>
                  <span className={cn(dsText.meta, "shrink-0 text-[color:var(--ds-fg-muted)]")}>
                    {surface.use}
                  </span>
                </div>
              ))}
            </PanelBody>
          </Panel>

          <Panel variant="card">
            <PanelHeader variant="card">
              <span className={cn(dsText.title, "font-semibold")}>Elevation</span>
            </PanelHeader>
            {/* on the darkest surface — a black shadow is invisible on the
                plane it is cast from */}
            <PanelBody variant="card" className="m-[var(--ds-space-cozy)] mt-0 flex flex-row flex-wrap items-end gap-[var(--ds-space-cozy)] rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-page)]">
              {ELEVATIONS.map((item) => (
                <span key={item.name} className="flex flex-col items-center gap-[var(--ds-space-snug)]">
                  <span
                    className={cn(
                      "size-12 rounded-[var(--ds-radius-lg)] border border-[color:var(--ds-border)] bg-[var(--ds-surface-1)]",
                      item.cls,
                    )}
                  />
                  <span className={cn(dsText.micro, "text-[color:var(--ds-fg-muted)]")}>{item.name}</span>
                </span>
              ))}
            </PanelBody>
          </Panel>
        </div>
      </div>
    </Section>
  );
}
