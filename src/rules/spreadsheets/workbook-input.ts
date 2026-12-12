import type JSZip from 'jszip';
import type { SaxesTagNS } from 'saxes';
import { ERROR_CATALOG } from '../../models/failures/error-catalog.js';

type ParserConstructor = typeof import('saxes').SaxesParser;

const mainNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const relationshipNamespace = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function worksheetPath(target: string): string {
  let url: URL, path: string;
  try { url = new URL(target, 'https://relay.invalid/xl/workbook.xml'); path = decodeURIComponent(url.pathname).slice(1); }
  catch (cause) { throw new Error(`SPREADSHEET_WORKSHEET_REFERENCE_INVALID: ${ERROR_CATALOG.SPREADSHEET_WORKSHEET_REFERENCE_INVALID.text}`, { cause }); }
  if (url.origin !== 'https://relay.invalid' || url.search || url.hash || path.includes('\\')
    || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error(`SPREADSHEET_WORKSHEET_REFERENCE_INVALID: ${ERROR_CATALOG.SPREADSHEET_WORKSHEET_REFERENCE_INVALID.text}`);
  return path;
}

async function readDimensions(archive: JSZip, SaxesParser: ParserConstructor) {
  const sheets: { name: string; relationship: string }[] = [];
  const targets = new Map<string, string>();
  const dimensions = new Map<string, { width: number; height: number }>();
  const scan = async (path: string, onTag: (tag: SaxesTagNS) => void): Promise<void> => {
    const entry = archive.file(path);
    if (!entry) throw new Error(`SPREADSHEET_WORKSHEET_REFERENCE_INVALID: ${ERROR_CATALOG.SPREADSHEET_WORKSHEET_REFERENCE_INVALID.text}`);
    const parser = new SaxesParser({ xmlns: true });
    parser.on('opentag', onTag);
    parser.on('error', cause => { throw new Error(`SPREADSHEET_WORKBOOK_XML_INVALID: ${ERROR_CATALOG.SPREADSHEET_WORKBOOK_XML_INVALID.text}`, { cause }); });
    parser.write(await entry.async('string')).close();
  };
  await scan('xl/workbook.xml', tag => {
    if (tag.local !== 'sheet' || tag.uri !== mainNamespace) return;
    const name = tag.attributes.name?.value;
    const relationship = Object.values(tag.attributes).find(attribute => attribute.local === 'id' && attribute.uri === relationshipNamespace)?.value;
    if (!name || !relationship || sheets.some(sheet => sheet.name === name)) throw new Error(`SPREADSHEET_WORKSHEET_REFERENCE_INVALID: ${ERROR_CATALOG.SPREADSHEET_WORKSHEET_REFERENCE_INVALID.text}`);
    sheets.push({ name, relationship });
  });
  await scan('xl/_rels/workbook.xml.rels', tag => {
    if (tag.local !== 'Relationship' || tag.uri !== 'http://schemas.openxmlformats.org/package/2006/relationships' || tag.attributes.Type?.value !== `${relationshipNamespace}/worksheet`) return;
    const id = tag.attributes.Id?.value, target = tag.attributes.Target?.value;
    if (!id || !target || targets.has(id) || tag.attributes.TargetMode?.value === 'External'
      || /^[a-z][a-z\d+.-]*:/iu.test(target) || target.startsWith('//') || target.includes('\\')) throw new Error(`SPREADSHEET_WORKSHEET_REFERENCE_INVALID: ${ERROR_CATALOG.SPREADSHEET_WORKSHEET_REFERENCE_INVALID.text}`);
    targets.set(id, worksheetPath(target));
  });
  for (const sheet of sheets) {
    const target = targets.get(sheet.relationship);
    if (!target) throw new Error(`SPREADSHEET_WORKSHEET_REFERENCE_INVALID: ${ERROR_CATALOG.SPREADSHEET_WORKSHEET_REFERENCE_INVALID.text}`);
    await scan(target, tag => {
      if (tag.local !== 'dimension' || tag.uri !== mainNamespace) return;
      const match = /^\$?([A-Z]{1,3})\$?([1-9]\d*)(?::\$?([A-Z]{1,3})\$?([1-9]\d*))?$/iu.exec(tag.attributes.ref?.value ?? '');
      if (!match || dimensions.has(sheet.name)) throw new Error(`SPREADSHEET_DIMENSIONS_INVALID: ${ERROR_CATALOG.SPREADSHEET_DIMENSIONS_INVALID.text}`);
      const column = (letters: string) => [...letters.toUpperCase()].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0);
      const left = column(match[1]), top = Number(match[2]), width = column(match[3] ?? match[1]), height = Number(match[4] ?? match[2]);
      if (left > width || top > height || width > 16_384 || height > 1_048_576) throw new Error(`SPREADSHEET_DIMENSIONS_INVALID: ${ERROR_CATALOG.SPREADSHEET_DIMENSIONS_INVALID.text}`);
      dimensions.set(sheet.name, { width, height });
    });
  }
  return dimensions;
}

export async function spreadsheetValueInput(data: ArrayBuffer): Promise<{ data: ArrayBuffer; dimensions: ReadonlyMap<string, { width: number; height: number }> }> {
  const [{ default: JSZip }, { SaxesParser }] = await Promise.all([import('jszip'), import('saxes')]);
  const archive = await JSZip.loadAsync(data);
  const dimensions = await readDimensions(archive, SaxesParser);
  let changed = false;
  for (const entry of Object.values(archive.files).filter(file => /^xl\/tables\/[^/]+\.xml$/u.test(file.name))) {
    const xml = await entry.async('string');
    const ranges: { start: number; end: number }[] = [];
    const parser = new SaxesParser({ xmlns: true });
    let depth = 0, tagStart = 0, filterStart = 0;
    let filterDepth: number | undefined;
    parser.on('opentagstart', () => { tagStart = xml.lastIndexOf('<', parser.position - 1); });
    parser.on('opentag', tag => {
      depth++;
      if (depth === 2 && tag.local === 'autoFilter' && tag.uri === 'http://schemas.openxmlformats.org/spreadsheetml/2006/main') {
        filterStart = tagStart;
        filterDepth = depth;
      }
    });
    parser.on('closetag', () => {
      if (depth === filterDepth) {
        ranges.push({ start: filterStart, end: parser.position });
        filterDepth = undefined;
      }
      depth--;
    });
    try { parser.write(xml).close(); }
    catch (cause) { throw new Error('SPREADSHEET_TABLE_XML_INVALID', { cause }); }
    if (!ranges.length) continue;
    let cursor = 0;
    const retained = ranges.map(range => {
      const content = xml.slice(cursor, range.start);
      cursor = range.end;
      return content;
    }).join('') + xml.slice(cursor);
    archive.file(entry.name, retained);
    changed = true;
  }
  return { data: changed ? await archive.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' }) : data, dimensions };
}
