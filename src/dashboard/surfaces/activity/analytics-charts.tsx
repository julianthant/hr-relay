import { useContext, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { dsText } from "../../ds/theme/tokens.js";
import "./analytics-charts.css";
import { RUNS_CHART_HEIGHT, SMALL_LINE_HEIGHT, RunsDateContext, analyticsClock, countScale, finished, share, type AnalyticsBucket } from "./analytics-model.js";

const AXIS = "text-control tabular-nums text-ui-secondary";

interface ChartDay { label: string; date: string; step: number }
interface Point { name: string; description?: string; rows: readonly { name: string; value: string }[] }
type Render = (active: number | null) => ReactNode;

function chartAxis(days: readonly ChartDay[], compact: boolean) {
  const step = days[0].step;
  const column = step === 1 ? "Day" : step === 7 ? "Week" : "Period";
  const longDates = days.some(day => day.label.includes(","));
  const limit = compact ? (longDates ? 2 : 4) : (longDates ? 5 : 7);
  const inset = longDates ? "mx-12" : compact ? "mx-6" : "ml-12 mr-6";
  const showLabel = (index: number) => days.length <= limit || index === 0 || index === days.length - 1
    || (limit > 2 && index === Math.floor(days.length / 2));
  const pointDate = (day: ChartDay) => !compact && step === 1 ? day.label : day.date;
  return { column, inset, showLabel, pointDate };
}

function ChartFrame({ label: title, days, scale, height, renderHeader, renderFooter, points, renderPlot, source, publish }: {
  label: string; days: readonly ChartDay[]; scale: ReturnType<typeof countScale>; height: number;
  renderHeader?: Render; renderFooter?: Render; points: readonly Point[]; renderPlot: Render; source: object; publish?: (date: string | null) => void;
}) {
  const { ticks, top } = scale;
  const { column, inset, showLabel, pointDate } = chartAxis(days, ticks.length === 0);
  const label = `${title} per ${column.toLowerCase()}`;
  const pointer = useRef(false);
  const [current, setCurrent] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const [keyboard, setKeyboard] = useState<number | null>(null);
  const [previous, setPrevious] = useState(source);
  const reset = () => {
    setHover(null);
    setKeyboard(null);
  };
  if (previous !== source) {
    setPrevious(source);
    reset();
  }
  const active = hover ?? keyboard;
  const date = active === null ? null : days[active].date;
  useLayoutEffect(() => {
    publish?.(date);
    return () => publish?.(null);
  }, [date, publish]);
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Tab") return reset();
    if (event.key === "Escape" && active !== null) {
      event.preventDefault();
      return reset();
    }
    const next = { ArrowRight: current + 1, ArrowLeft: current - 1, Home: 0, End: days.length - 1 }[event.key];
    if (typeof next !== "number") return;
    event.preventDefault();
    pointer.current = false;
    const index = Math.min(days.length - 1, Math.max(0, next));
    setHover(null);
    setKeyboard(index);
    const cell = event.currentTarget.children[index];
    if (cell instanceof HTMLElement) cell.focus();
  };
  return <figure aria-label={label} className="ds-chart relative m-0 min-w-0">
    {renderHeader?.(active)}
    <div role="grid" aria-label={label} aria-readonly="true" className={`relative ${inset}`} style={{ height }}>
      {ticks.map(tick => <div key={tick.value} aria-hidden className="pointer-events-none absolute inset-x-0 border-t border-ui-stroke" style={{ top: `${(1 - tick.value / top) * 100}%` }}>
        <span className={`absolute -left-12 -top-2 w-9 text-right ${AXIS}`}>{tick.label}</span>
      </div>)}
      {renderPlot(active)}
      <div role="row" className="absolute inset-0 flex" onKeyDown={move}>
        {days.map((day, index) => <div key={day.date} tabIndex={index === current ? 0 : -1} role="gridcell" aria-selected={active === index}
          aria-label={`${pointDate(day)}: ${points[index].name}`} aria-description={points[index].description}
          className="relative h-full min-w-0 flex-1 rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[color:var(--ds-accent)]"
          onPointerEnter={event => {
            if (!event.currentTarget.closest("figure")?.querySelector("button:focus")) setHover(index);
          }}
          onPointerDown={event => {
            pointer.current = true;
            setKeyboard(null);
            setHover(index);
            if (event.pointerType === "touch") event.currentTarget.focus({ preventScroll: true });
          }}
          onPointerUp={() => { pointer.current = false; }}
          onPointerCancel={() => {
            pointer.current = false;
            reset();
          }}
          onPointerLeave={event => {
            pointer.current = false;
            if (event.pointerType !== "touch") setHover(null);
          }}
          onFocus={() => {
            setCurrent(index);
            if (pointer.current) setHover(index);
            else {
              setHover(null);
              setKeyboard(index);
            }
          }} onBlur={reset}>
          {showLabel(index) && <span aria-hidden className={`pointer-events-none absolute left-1/2 top-full mt-3 -translate-x-1/2 whitespace-nowrap ${AXIS}`}>{day.label}</span>}
        </div>)}
      </div>
    </div>
    <div className="h-8" />
    {renderFooter?.(active)}
    <table className="sr-only"><caption>{label}</caption><thead><tr><th>{column}</th>{points[0].rows.map(row => <th key={row.name}>{row.name}</th>)}</tr></thead>
      <tbody>{days.map((day, index) => <tr key={day.date}><th>{pointDate(day)}</th>{points[index].rows.map(row => <td key={row.name}>{row.value}</td>)}</tr>)}</tbody></table>
  </figure>;
}

interface Outcome { key: "done" | "failed" | "attention"; label: string; color: string }

function runPoint(day: AnalyticsBucket, outcomes: readonly Outcome[]): Point {
  const total = finished(day);
  const time = analyticsClock(day.typicalSeconds);
  const shares = outcomes.map(line => `${line.label} ${share(day[line.key], total)}`);
  return {
    name: outcomes.map(line => `${line.label} ${day[line.key]}`).join(" · "),
    description: [day.step === 1 ? day.date : null, `Runs ${total}`, ...shares, `Typical time ${time}`].filter(Boolean).join(" · "),
    rows: [
      { name: "Runs", value: String(total) },
      ...outcomes.map(line => ({ name: line.label, value: `${day[line.key]} · ${share(day[line.key], total)}` })),
      { name: "Typical time", value: time },
    ],
  };
}

export function StackedBars({ days, outcomes, renderFooter, source }: {
  days: readonly AnalyticsBucket[]; outcomes: readonly Outcome[]; renderFooter: Render; source: object;
}) {
  const publish = useContext(RunsDateContext);
  const scale = countScale(Math.max(...days.map(finished)));
  return <ChartFrame label="Runs" days={days} scale={scale} height={RUNS_CHART_HEIGHT} renderFooter={renderFooter} source={source} publish={publish}
    points={days.map(day => runPoint(day, outcomes))}
    renderPlot={active => <div className="pointer-events-none absolute inset-0 flex items-end">
      {days.map((day, index) => <div key={day.date} className="flex h-full min-w-0 flex-1 flex-col-reverse items-center">
        <div className="analytics-stack flex w-[72%] max-w-20 flex-col-reverse overflow-hidden rounded-t-[var(--ds-radius-xs)]"
          style={{ height: `${finished(day) / scale.top * 100}%`, opacity: active === null || active === index ? 1 : 0.38 }}>
          {outcomes.map(line => day[line.key] > 0 && <span key={line.key} aria-hidden className="block w-full" style={{ flexGrow: day[line.key], flexBasis: 0, background: line.color }} />)}
        </div>
      </div>)}
    </div>} />;
}

export function SmallLine({ label, name, days, values, total, source }: {
  label: string; name: string; days: readonly ChartDay[]; values: readonly number[]; total: number; source: object;
}) {
  const { top } = countScale(Math.max(0, ...values));
  const x = (index: number) => (index + 0.5) / days.length * 100;
  const y = (value: number) => 100 - value / top * 100;
  return <ChartFrame label={label} days={days} scale={{ top, ticks: [] }} height={SMALL_LINE_HEIGHT} source={source}
    renderHeader={active => <div className="mb-4">
      <p className="m-0 text-control text-ui-secondary">{label}{active !== null && ` · ${days[active].date}`}</p>
      <p className={`m-0 ${dsText.section} tabular-nums text-ui-primary`}>{active === null ? total : values[active]}</p>
    </div>}
    points={values.map(value => ({ name: `${name} ${value}`, rows: [{ name, value: String(value) }] }))}
    renderPlot={active => {
      const mark = active ?? values.length - 1;
      return <>
        <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none">
          <polyline fill="none" stroke="var(--ui-secondary)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke"
            points={values.map((value, index) => `${x(index)},${y(value)}`).join(" ")} />
        </svg>
        {values.length > 0 && <span aria-hidden className="ds-chart-dot" style={{ left: `${x(mark)}%`, top: `${y(values[mark])}%`, background: "var(--ui-secondary)" }} />}
      </>;
    }} />;
}
