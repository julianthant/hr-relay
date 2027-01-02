import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { StatusDot, type DsStatus } from "../../ds/ui.js";
import { dsElev, dsSurface, dsText } from "../../ds/theme/tokens.js";
import "./analytics-charts.css";
import { RUNS_CHART_HEIGHT, SMALL_LINE_HEIGHT, countScale, type RunsInspection } from "./analytics-model.js";

const AXIS = "text-body tabular-nums text-ui-secondary";

export interface ChartDay { label: string; date: string }
interface ChartSeries { id: string; color: string; values: readonly (number | null)[] }
interface Tip { title: string; rows: readonly { name: string; value: string; status?: DsStatus }[] }
interface Hover { index: number; x: number; top: number }

const sumAt = (series: readonly ChartSeries[], index: number) => series.reduce((total, line) => total + (line.values[index] ?? 0), 0);
export function ChartHeading({ label, value }: { label: string; value: string }) {
  return <div className="mb-4"><p className="m-0 text-body text-ui-secondary">{label}</p><p className={`m-0 ${dsText.display} tabular-nums text-ui-primary`}>{value}</p></div>;
}

function watchInspection(plot: HTMLElement, clear: () => void) {
  const outside = (event: PointerEvent) => {
    if (event.target instanceof Node && !plot.contains(event.target)) clear();
  };
  const escape = (event: globalThis.KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    clear();
  };
  document.addEventListener("pointerdown", outside);
  document.addEventListener("keydown", escape);
  return () => {
    document.removeEventListener("pointerdown", outside);
    document.removeEventListener("keydown", escape);
  };
}

function ChartFrame({ label, days, ticks, top, height, header, tip, renderPlot, inspection }: {
  label: string; days: readonly ChartDay[]; ticks: readonly { value: number; label: string }[]; top: number; height: number;
  header?: ReactNode; tip: (index: number) => Tip; renderPlot: (active: number | null) => ReactNode;
  inspection?: RunsInspection;
}) {
  const card = useRef<HTMLElement>(null), plotArea = useRef<HTMLDivElement>(null), tipBox = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const [current, setCurrent] = useState(0);
  const stride = days.length > 10 ? Math.ceil(days.length / 6) : 1;
  const selected = inspection ? inspection.active?.index ?? null : hover?.index ?? null;
  const clear = () => {
    setHover(null);
    inspection?.select(null);
  };
  const show = (index: number, cell: HTMLElement) => {
    if (inspection && !inspection.enabled) return;
    inspection?.select({ index, date: days[index].date });
    const outer = card.current?.getBoundingClientRect(), inner = plotArea.current?.getBoundingClientRect(), box = cell.getBoundingClientRect();
    if (outer && inner) setHover({ index, x: box.left + box.width / 2 - outer.left, top: inner.top - outer.top });
  };
  const select = inspection?.select;
  useLayoutEffect(() => {
    const box = tipBox.current, outer = card.current;
    if (selected === null || !hover || !box || !outer) return;
    const flip = hover.x + 14 + box.offsetWidth > outer.clientWidth - 8;
    box.style.left = `${Math.max(8, flip ? hover.x - 14 - box.offsetWidth : hover.x + 14)}px`;
    box.style.top = `${Math.max(8, Math.min(hover.top, outer.clientHeight - box.offsetHeight - 8))}px`;
    const plot = plotArea.current;
    if (select && plot) return watchInspection(plot, () => select(null));
  }, [hover, select, selected]);
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      if (inspection && selected !== null) event.preventDefault();
      return clear();
    }
    const next = { ArrowRight: current + 1, ArrowLeft: current - 1, Home: 0, End: days.length - 1 }[event.key];
    if (typeof next !== "number") return;
    event.preventDefault();
    const index = Math.min(days.length - 1, Math.max(0, next));
    const cell = event.currentTarget.children[index];
    if (!(cell instanceof HTMLElement)) return;
    if (document.activeElement === cell) show(index, cell);
    else cell.focus();
  };
  const active = selected === null ? null : tip(selected);
  return <figure ref={card} aria-label={label} className="ds-chart relative m-0 min-w-0 rounded-[var(--ds-row-radius)] border border-ui-stroke bg-[var(--ds-card-bg)] px-[var(--ds-row-pad-x)] py-4">
    {header}
    <div ref={plotArea} role="grid" aria-label={label} aria-readonly="true" className="relative ml-9" style={{ height }}>
      {ticks.map(tick => <div key={tick.value} aria-hidden className="pointer-events-none absolute inset-x-0 border-t border-ui-stroke" style={{ top: `${(1 - tick.value / top) * 100}%` }}><span className={`absolute -left-9 -top-2 w-7 text-right ${AXIS}`}>{tick.label}</span></div>)}
      {selected !== null && <span aria-hidden className="ds-chart-guide" style={{ left: `${(selected + 0.5) / days.length * 100}%` }} />}
      {renderPlot(selected)}
      <div role="row" className="absolute inset-0 flex" onKeyDown={move}>
        {days.map((day, index) => <div key={day.date} tabIndex={index === current ? 0 : -1} role="gridcell"
          aria-selected={inspection ? selected === index : undefined}
          aria-label={`${inspection ? day.date : day.label}: ${tip(index).rows.map(row => `${row.name} ${row.value}`).join(" · ")}`}
          className="relative h-full min-w-0 flex-1 rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[color:var(--ds-accent)]"
          onPointerEnter={event => { if (!inspection || event.pointerType !== "touch") show(index, event.currentTarget); }}
          onPointerDown={inspection && (event => {
            if (event.pointerType !== "touch") return;
            show(index, event.currentTarget);
            event.currentTarget.focus({ preventScroll: true });
          })}
          onPointerLeave={event => { if (!inspection || event.pointerType !== "touch") clear(); }}
          onPointerCancel={inspection && clear}
          onFocus={event => { setCurrent(index); show(index, event.currentTarget); }} onBlur={clear}>
          {index % stride === 0 && <span aria-hidden className={`absolute inset-x-0 top-full mt-2 whitespace-nowrap text-center ${AXIS}`}>{day.label}</span>}
        </div>)}
      </div>
    </div>
    <div className="h-6" />
    {hover && active && <div ref={tipBox} aria-hidden className={`ds-chart-tip ${dsSurface.overlay} ${dsElev.mid}`}>
      <p className="m-0 text-body font-medium text-ui-primary">{active.title}</p>
      <p className="m-0 text-body text-ui-muted">{days[hover.index]?.date}</p>
      <ul className="ds-chart-tip-rows">{active.rows.map(row => <li key={row.name} className="text-body">
        {row.status && <StatusDot status={row.status} />}<span className="min-w-0 flex-1 truncate text-ui-muted">{row.name}</span><span className="tabular-nums text-ui-primary">{row.value}</span>
      </li>)}</ul>
    </div>}
    <table className="sr-only"><caption>{label}</caption><thead><tr><th>Day</th>{tip(0).rows.map(row => <th key={row.name}>{row.name}</th>)}</tr></thead>
      <tbody>{days.map((day, index) => <tr key={day.date}><th>{inspection ? day.date : day.label}</th>{tip(index).rows.map(row => <td key={row.name}>{row.value}</td>)}</tr>)}</tbody></table>
  </figure>;
}

export function StackedBars({ label, days, series, header, inspection, details }: {
  label: string; days: readonly ChartDay[]; series: readonly ChartSeries[]; header: ReactNode; inspection: RunsInspection;
  details: (index: number) => Tip;
}) {
  const { top, ticks } = countScale(Math.max(...days.map((_, index) => sumAt(series, index))));
  return <ChartFrame label={label} days={days} ticks={ticks} top={top} height={RUNS_CHART_HEIGHT} header={header} inspection={inspection} tip={details}
    renderPlot={active => <div className="pointer-events-none absolute inset-0 flex items-end">
      {days.map((day, index) => <div key={day.date} className="flex h-full min-w-0 flex-1 flex-col-reverse items-center">
        <div className="flex w-3/5 max-w-12 flex-col-reverse" style={{ height: `${sumAt(series, index) / top * 100}%`, opacity: active === null || active === index ? 1 : 0.38 }}>
          {series.map(line => (line.values[index] ?? 0) > 0 && <span key={line.id} aria-hidden className="block w-full last:rounded-t-[var(--ds-radius-xs)]" style={{ flexGrow: line.values[index] ?? 0, flexBasis: 0, background: line.color }} />)}
        </div>
      </div>)}
    </div>} />;
}

export function SmallLine({ label, name, days, values, summary, header }: {
  label: string; name: string; days: readonly ChartDay[]; values: readonly number[]; summary: (index: number) => string; header?: ReactNode;
}) {
  const { top } = countScale(Math.max(0, ...values));
  const x = (index: number) => (index + 0.5) / days.length * 100;
  const y = (value: number) => 100 - value / top * 100;
  return <ChartFrame label={label} days={days} ticks={[]} top={top} height={SMALL_LINE_HEIGHT} header={header}
    tip={index => ({ title: summary(index), rows: [{ name, value: String(values[index] ?? 0) }] })}
    renderPlot={active => {
      const mark = active ?? values.length - 1;
      return <>
        <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none">
          <polyline fill="none" stroke="var(--ui-secondary)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" points={values.map((value, index) => `${x(index)},${y(value)}`).join(" ")} />
        </svg>
        {values.length > 0 && <span aria-hidden className="ds-chart-dot" style={{ left: `${x(mark)}%`, top: `${y(values[mark] ?? 0)}%`, background: "var(--ui-secondary)" }} />}
      </>;
    }} />;
}
