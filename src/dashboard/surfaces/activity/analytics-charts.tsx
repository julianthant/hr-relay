import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { StatusDot, type DsStatus } from "../../ds/ui.js";
import { dsElev, dsSurface, dsText } from "../../ds/theme/tokens.js";
import "./analytics-charts.css";
import { RUNS_CHART_HEIGHT, SMALL_LINE_HEIGHT, countScale } from "./analytics-model.js";

const AXIS = "text-control tabular-nums text-ui-secondary";

interface ChartDay { label: string; date: string; step: number }
export interface ChartSeries { id: string; label: string; status?: DsStatus; color: string; values: readonly (number | null)[] }
interface Tip { title: string; rows: readonly { name: string; value: string; status?: DsStatus }[] }
interface Hover { index: number; x: number; top: number }

export function ChartHeading({ label, value }: { label: string; value: string }) {
  return <div className="mb-4"><p className="m-0 text-control text-ui-secondary">{label}</p><p className={`m-0 ${dsText.section} tabular-nums text-ui-primary`}>{value}</p></div>;
}

function ChartFrame({ label: title, shortDaily, days, ticks, top, height, header, footer, tip, renderPlot }: {
  label: string; shortDaily?: boolean; days: readonly ChartDay[]; ticks: readonly { value: number; label: string }[]; top: number; height: number;
  header?: ReactNode; footer?: ReactNode; tip: (index: number) => Tip; renderPlot: (active: number | null) => ReactNode;
}) {
  const card = useRef<HTMLElement>(null), plotArea = useRef<HTMLDivElement>(null), tipBox = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const [current, setCurrent] = useState(0);
  const compact = ticks.length === 0;
  const step = days[0].step;
  const column = step === 1 ? "Day" : step === 7 ? "Week" : "Period";
  const label = `${title} per ${column.toLowerCase()}`;
  const pointDate = (day: ChartDay) => shortDaily && step === 1 ? day.label : day.date;
  const longDates = days.some(day => day.label.includes(","));
  const limit = compact ? (longDates ? 2 : 4) : (longDates ? 5 : 7);
  const inset = longDates ? "mx-12" : compact ? "mx-6" : "ml-12 mr-6";
  const showLabel = (index: number) => days.length <= limit || index === 0 || index === days.length - 1
    || (limit > 2 && index === Math.floor(days.length / 2));
  const show = (index: number, cell: HTMLElement) => {
    const outer = card.current?.getBoundingClientRect(), inner = plotArea.current?.getBoundingClientRect(), box = cell.getBoundingClientRect();
    if (outer && inner) setHover({ index, x: box.left + box.width / 2 - outer.left, top: inner.top - outer.top });
  };
  useLayoutEffect(() => {
    const box = tipBox.current, outer = card.current;
    if (!hover || !box || !outer) return;
    const flip = hover.x + 14 + box.offsetWidth > outer.clientWidth - 8;
    box.style.left = `${Math.max(8, flip ? hover.x - 14 - box.offsetWidth : hover.x + 14)}px`;
    box.style.top = `${Math.max(8, Math.min(hover.top, outer.clientHeight - box.offsetHeight - 8))}px`;
  }, [hover]);
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") return setHover(null);
    const next = { ArrowRight: current + 1, ArrowLeft: current - 1, Home: 0, End: days.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    (event.currentTarget.children[Math.min(days.length - 1, Math.max(0, next))] as HTMLElement | undefined)?.focus();
  };
  const active = hover ? tip(hover.index) : null;
  return <figure ref={card} aria-label={label} className="ds-chart relative m-0 min-w-0">
    {header}
    <div ref={plotArea} role="grid" aria-label={label} aria-readonly="true" className={`relative ${inset}`} style={{ height }}>
      {ticks.map(tick => <div key={tick.value} aria-hidden className="pointer-events-none absolute inset-x-0 border-t border-ui-stroke" style={{ top: `${(1 - tick.value / top) * 100}%` }}><span className={`absolute -left-12 -top-2 w-9 text-right ${AXIS}`}>{tick.label}</span></div>)}
      {hover && <span aria-hidden className="ds-chart-guide" style={{ left: `${(hover.index + 0.5) / days.length * 100}%` }} />}
      {renderPlot(hover?.index ?? null)}
      <div role="row" className="absolute inset-0 flex" onKeyDown={move}>
        {days.map((day, index) => <div key={day.date} tabIndex={index === current ? 0 : -1} role="gridcell"
          aria-label={`${pointDate(day)}: ${tip(index).rows.map(row => `${row.name} ${row.value}`).join(" · ")}`}
          className="relative h-full min-w-0 flex-1 rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[color:var(--ds-accent)]"
          onPointerEnter={event => show(index, event.currentTarget)} onPointerLeave={() => setHover(null)} onFocus={event => { setCurrent(index); show(index, event.currentTarget); }} onBlur={() => setHover(null)}>
          {showLabel(index) && <span aria-hidden className={`absolute left-1/2 top-full mt-3 -translate-x-1/2 whitespace-nowrap ${AXIS}`}>{day.label}</span>}
        </div>)}
      </div>
    </div>
    <div className="h-8" />
    {footer}
    {hover && active && <div ref={tipBox} aria-hidden className={`ds-chart-tip ${dsSurface.overlay} ${dsElev.mid}`}>
      <p className="m-0 text-body font-medium text-ui-primary">{active.title}</p>
      <p className="m-0 text-body text-ui-muted">{days[hover.index]?.date}</p>
      <ul className="ds-chart-tip-rows">{active.rows.map(row => <li key={row.name} className="text-body">
        {row.status && <StatusDot status={row.status} />}<span className="min-w-0 flex-1 truncate text-ui-muted">{row.name}</span><span className="tabular-nums text-ui-primary">{row.value}</span>
      </li>)}</ul>
    </div>}
    <table className="sr-only"><caption>{label}</caption><thead><tr><th>{column}</th>{tip(0).rows.map(row => <th key={row.name}>{row.name}</th>)}</tr></thead>
      <tbody>{days.map((day, index) => <tr key={day.date}><th>{pointDate(day)}</th>{tip(index).rows.map(row => <td key={row.name}>{row.value}</td>)}</tr>)}</tbody></table>
  </figure>;
}

export function StackedBars({ label, days, series, unit, height = RUNS_CHART_HEIGHT, footer }: {
  label: string; days: readonly ChartDay[]; series: readonly ChartSeries[]; unit: readonly [string, string]; height?: number; footer?: ReactNode;
}) {
  const totals = days.map((_, index) => series.reduce((sum, line) => sum + (line.values[index] ?? 0), 0));
  const { top, ticks } = countScale(Math.max(...totals));
  return <ChartFrame key={days.length} label={label} shortDaily days={days} ticks={ticks} top={top} height={height} footer={footer}
    tip={index => ({ title: `${totals[index]} ${totals[index] === 1 ? unit[0] : unit[1]}`,
      rows: series.map(line => ({ name: line.label, value: String(line.values[index] ?? 0), status: line.status })) })}
    renderPlot={active => <div className="pointer-events-none absolute inset-0 flex items-end">
      {days.map((day, index) => <div key={day.date} className="flex h-full min-w-0 flex-1 flex-col-reverse items-center">
        <div className="flex w-[72%] max-w-20 flex-col-reverse overflow-hidden rounded-t-[var(--ds-radius-xs)]" style={{ height: `${totals[index] / top * 100}%`, filter: active === index ? "var(--chart-lift)" : undefined }}>
          {series.map(line => (line.values[index] ?? 0) > 0 && <span key={line.id} aria-hidden className="block w-full" style={{ flexGrow: line.values[index] ?? 0, flexBasis: 0, background: line.color }} />)}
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
  return <ChartFrame key={days.length} label={label}
    days={days} ticks={[]} top={top} height={SMALL_LINE_HEIGHT} header={header}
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
