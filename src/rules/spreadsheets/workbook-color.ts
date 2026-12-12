import type { Fill } from '@shbernal/ts-xlsx';
import type { EditableWorkbook, SheetCell } from './workbook-io.js';

const indexedColors = ['000000','FFFFFF','FF0000','00FF00','0000FF','FFFF00','FF00FF','00FFFF','000000','FFFFFF','FF0000','00FF00','0000FF','FFFF00','FF00FF','00FFFF','800000','008000','000080','808000','800080','008080','C0C0C0','808080','9999FF','993366','FFFFCC','CCFFFF','660066','FF8080','0066CC','CCCCFF','000080','FF00FF','FFFF00','00FFFF','800080','800000','008080','0000FF','00CCFF','CCFFFF','CCFFCC','FFFF99','99CCFF','FF99CC','CC99FF','FFCC99','3366FF','33CCCC','99CC00','FFCC00','FF9900','FF6600','666699','969696','003366','339966','003300','333300','993300','993366','333399','333333'];
const themeKeys = ['lt1','dk1','lt2','dk2','accent1','accent2','accent3','accent4','accent5','accent6','hlink','folHlink'];

type Color = { argb?: string; theme?: number; indexed?: number; tint?: number };
function themePalette(themes: EditableWorkbook['themes']): readonly string[] {
  const xml = Object.values(themes).find(value => typeof value === 'string' && value.includes('clrScheme'));
  if (!xml) return [];
  return themeKeys.map(key => {
    const block = new RegExp(`<a:${key}\\b[^>]*>([\\s\\S]*?)</a:${key}>`).exec(xml)?.[1];
    return block?.match(/(?:lastClr|val)="([0-9a-fA-F]{6})"/)?.[1] ?? '';
  });
}
export function spreadsheetColor(color: Color | undefined, themes: EditableWorkbook['themes']): string | undefined {
  if (!color || color.indexed === 64 || color.indexed === 65) return undefined;
  const source = color.argb?.slice(-6) ?? (color.theme !== undefined ? themePalette(themes)[color.theme] : color.indexed !== undefined ? indexedColors[color.indexed] : undefined);
  if (!source || !/^[0-9a-f]{6}$/i.test(source)) throw new Error('SPREADSHEET_FILL_COLOR_UNSUPPORTED');
  const tint = color.tint ?? 0;
  if (tint < -1 || tint > 1) throw new Error('SPREADSHEET_FILL_TINT_INVALID');
  return tintedColor(source, tint);
}

function tintedColor(source: string, tint: number): string {
  const rgb = [0, 2, 4].map(index => parseInt(source.slice(index, index + 2), 16));
  const [r, g, b] = rgb.map(value => value / 255) as [number, number, number];
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  const lum = (max + min) / 2;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lum - 1));
  let hue = delta === 0 ? 0 : max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  hue = (hue + 6) % 6;
  const nextLum = tint < 0 ? lum * (1 + tint) : lum * (1 - tint) + tint;
  const c = (1 - Math.abs(2 * nextLum - 1)) * saturation, x = c * (1 - Math.abs(hue % 2 - 1)), m = nextLum - c / 2;
  const channels = hue < 1 ? [c,x,0] : hue < 2 ? [x,c,0] : hue < 3 ? [0,c,x] : hue < 4 ? [0,x,c] : hue < 5 ? [x,0,c] : [c,0,x];
  return `#${channels.map(value => Math.round((value + m) * 255).toString(16).padStart(2, '0')).join('')}`;
}
export function fillBackground(fill: SheetCell['fill'], themes: EditableWorkbook['themes']): string | undefined {
  if (!fill) return undefined;
  if (fill.type === 'pattern') {
    if (fill.pattern === 'none' || fill.pattern === 'gray125') return undefined;
    const fg = spreadsheetColor(fill.fgColor, themes), bg = spreadsheetColor(fill.bgColor, themes);
    if (fill.pattern === 'solid') return fg ?? bg;
    return fg && bg ? `repeating-linear-gradient(45deg, ${fg} 0 1px, ${bg} 1px 4px)` : fg ?? bg;
  }
  const stops = fill.stops.map(stop => `${spreadsheetColor(stop.color, themes)} ${stop.position * 100}%`);
  return fill.gradient === 'angle' ? `linear-gradient(${fill.degree + 90}deg, ${stops.join(',')})` : `radial-gradient(${stops.join(',')})`;
}
export function fromLibraryFill(fill: Fill | undefined): SheetCell['fill'] {
  if (!fill) return undefined;
  if (fill.type === 'pattern') {
    const { bgColor, ...pattern } = structuredClone(fill);
    return pattern.pattern === 'solid' && bgColor?.indexed === 64 && Object.keys(bgColor).length === 1
      ? pattern : { ...pattern, ...(bgColor === undefined ? {} : { bgColor }) };
  }
  return fill.gradient === 'linear'
    ? { type: 'gradient', gradient: 'angle', degree: fill.degree ?? 0, stops: fill.stops.map(stop => structuredClone(stop)) }
    : { type: 'gradient', gradient: 'path', center: { left: fill.left ?? 0, top: fill.top ?? 0 }, stops: fill.stops.map(stop => structuredClone(stop)) };
}
export function toLibraryFill(fill: NonNullable<SheetCell['fill']>): Fill {
  if (fill.type === 'pattern') return structuredClone(fill);
  return fill.gradient === 'angle'
    ? { type: 'gradient', gradient: 'linear', degree: fill.degree, stops: structuredClone(fill.stops) }
    : { type: 'gradient', gradient: 'path', left: fill.center.left, top: fill.center.top, stops: structuredClone(fill.stops) };
}
export function defaultCellFont(font: unknown): boolean {
  if (font === undefined) return true;
  if (!font || typeof font !== 'object') return false;
  const value = font as Record<string, unknown>;
  return Object.keys(value).every(key => ['name', 'size', 'family', 'scheme', 'color'].includes(key))
    && value.name === 'Calibri' && value.size === 11 && value.family === 2 && value.scheme === 'minor'
    && value.color !== null && typeof value.color === 'object'
    && Object.keys(value.color).length === 1 && (value.color as Record<string, unknown>).theme === 1;
}
