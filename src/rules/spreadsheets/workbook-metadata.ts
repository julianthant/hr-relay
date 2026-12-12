import type { SaxesTagNS } from 'saxes';

type Attributes = SaxesTagNS['attributes'][string][];
type Attribute = (name: string) => string | undefined;

const workbookElements = new Set(['workbook', 'bookViews', 'workbookView', 'sheets', 'sheet']);
const defaultWorkbookView: Readonly<Record<string, string>> = { activeTab: '0', xWindow: '-110', yWindow: '-110', windowWidth: '19420', windowHeight: '12220' };
const sheetElements = new Set(['worksheet', 'dimension', 'sheetViews', 'sheetView', 'sheetFormatPr', 'cols', 'col', 'sheetData', 'row', 'c', 'v', 'is', 't', 'r', 'rPr', 'rFont', 'b', 'i', 'u', 'strike', 'sz', 'color', 'family', 'scheme', 'vertAlign', 'charset', 'f', 'hyperlinks', 'hyperlink']);
const styleElements = new Set(['styleSheet', 'numFmts', 'numFmt', 'fonts', 'font', 'sz', 'color', 'name', 'family', 'scheme', 'b', 'i', 'u', 'strike', 'vertAlign', 'charset', 'fills', 'fill', 'patternFill', 'fgColor', 'bgColor', 'gradientFill', 'stop', 'borders', 'border', 'left', 'right', 'top', 'bottom', 'diagonal', 'cellStyleXfs', 'xf', 'cellXfs', 'cellStyles', 'cellStyle', 'dxfs']);
const stringElements = new Set(['sst', 'si', 't', 'r', 'rPr', 'rFont', 'b', 'i', 'u', 'strike', 'sz', 'color', 'family', 'scheme', 'vertAlign', 'charset']);
const elementAttributes: Record<string, readonly string[]> = {
  workbookView: ['activeTab', 'xWindow', 'yWindow', 'windowWidth', 'windowHeight'], sheet: ['name', 'sheetId'], dimension: ['ref'],
  sheetView: ['workbookViewId', 'tabSelected'], sheetFormatPr: ['defaultRowHeight'],
  col: ['min', 'max', 'hidden'], row: ['r', 'spans'], c: ['r', 's', 't'],
  hyperlink: ['ref', 'location', 'tooltip'], sst: ['count', 'uniqueCount'],
  numFmts: ['count'], numFmt: ['numFmtId', 'formatCode'], fonts: ['count'],
  sz: ['val'], color: ['rgb', 'theme', 'indexed', 'tint'], name: ['val'], rFont: ['val'],
  family: ['val'], scheme: ['val'], b: ['val'], i: ['val'], u: ['val'], strike: ['val'],
  vertAlign: ['val'], charset: ['val'], fills: ['count'], patternFill: ['patternType'],
  fgColor: ['rgb', 'theme', 'indexed', 'tint'], bgColor: ['rgb', 'theme', 'indexed', 'tint'],
  gradientFill: ['type', 'degree', 'left', 'right', 'top', 'bottom'], stop: ['position'],
  borders: ['count'], cellStyleXfs: ['count'], cellXfs: ['count'],
  xf: ['numFmtId', 'fontId', 'fillId', 'borderId', 'xfId', 'quotePrefix', 'applyNumberFormat', 'applyFont', 'applyFill', 'applyBorder'],
  cellStyles: ['count'], cellStyle: ['name', 'xfId', 'builtinId'], dxfs: ['count'],
};

function unsupportedStyle(tag: SaxesTagNS, attribute: Attribute): boolean {
  let unsupported = false;
  if (['fonts', 'borders', 'cellStyleXfs', 'cellStyles'].includes(tag.local) && Number(attribute('count')) > 1) unsupported = true;
  if (tag.local === 'dxfs' && Number(attribute('count')) !== 0) unsupported = true;
  return unsupported || unsupportedFormat(tag, attribute);
}

function unsupportedFormat(tag: SaxesTagNS, attribute: Attribute) {
  let unsupported = false;
  if (tag.local === 'xf' && ((attribute('quotePrefix') !== undefined && attribute('quotePrefix') !== '0') || (attribute('xfId') !== undefined && attribute('xfId') !== '0'))) unsupported = true;
  if (tag.local === 'cellStyle' && (attribute('name') !== 'Normal' || attribute('xfId') !== '0' || attribute('builtinId') !== undefined && attribute('builtinId') !== '0')) unsupported = true;
  return unsupported;
}

function unsupportedView(tag: SaxesTagNS, attributes: Attributes, attribute: Attribute, isWorkbook: boolean) {
  let unsupported = false;
  if (isWorkbook) {
    if (tag.local === 'workbookView' && attributes.some(value => value.value !== defaultWorkbookView[value.local])) unsupported = true;
    if (tag.local === 'sheet' && attributes.some(value => !['name', 'sheetId', 'id'].includes(value.local))) unsupported = true;
    return unsupported;
  }
  return unsupportedSheetView(tag, attributes, attribute);
}

function unsupportedSheetView(tag: SaxesTagNS, attributes: Attributes, attribute: Attribute) {
  let unsupported = false;
  if (tag.local === 'sheetView' && attributes.some(value => !(value.local === 'workbookViewId' && value.value === '0') && !(value.local === 'tabSelected' && value.value === '1'))) unsupported = true;
  if (tag.local === 'sheetFormatPr' && attributes.some(value => value.local !== 'defaultRowHeight' || value.value !== '15')) unsupported = true;
  if (tag.local === 'col' && attributes.some(value => !['min', 'max', 'hidden'].includes(value.local))) unsupported = true;
  if (tag.local === 'row' && attributes.some(value => !['r', 'spans'].includes(value.local))) unsupported = true;
  if (tag.local === 'c' && attributes.some(value => !['r', 's', 't'].includes(value.local))) unsupported = true;
  if (tag.local === 'hyperlink' && (attribute('ref') === undefined || attribute('ref')!.includes(':') || attributes.some(value => !['ref', 'id', 'location', 'tooltip'].includes(value.local)))) unsupported = true;
  return unsupported;
}

function validStamp(attributes: Attributes, resolve: (prefix: string) => string | undefined) {
  if (attributes.length !== 1 || attributes[0].uri !== 'http://www.w3.org/2001/XMLSchema-instance' || attributes[0].local !== 'type') return false;
  const [prefix, local] = attributes[0].value.split(':');
  return local === 'W3CDTF' && resolve(prefix) === 'http://purl.org/dc/terms/';
}

function unsupportedProperties(tag: SaxesTagNS, parent: string | undefined, depth: number, count: number) {
  return tag.uri !== 'http://schemas.openxmlformats.org/officeDocument/2006/extended-properties'
          || !(parent === undefined && tag.local === 'Properties' || parent === 'Properties' && depth === 2 && tag.local === 'Application')
          || count > 0;
}

function coreProperty(tag: SaxesTagNS, parent: string | undefined, depth: number) {
  if (parent === undefined && tag.local === 'coreProperties' && tag.uri === 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties') return 'root';
  if (parent === 'coreProperties' && depth === 2 && ['created', 'modified'].includes(tag.local) && tag.uri === 'http://purl.org/dc/terms/') return 'stamp';
  return 'invalid';
}

function unsupportedAttributes(tag: SaxesTagNS, contentAttributes: Attributes) {
  return contentAttributes.some(attribute => attribute.uri === ''
      ? !(elementAttributes[tag.local] ?? []).includes(attribute.local)
      : !(attribute.uri === 'http://schemas.openxmlformats.org/officeDocument/2006/relationships' && attribute.local === 'id' && ['sheet', 'hyperlink'].includes(tag.local))
        && !(attribute.uri === 'http://www.w3.org/XML/1998/namespace' && attribute.local === 'space' && tag.local === 't'));
}

function unsupportedElement(
  tag: SaxesTagNS, { isStyles, isStrings, isWorkbook }: Record<string, boolean>,
  font: { open: boolean; parts: string[] },
) {
  const attributes = Object.values(tag.attributes).filter(attribute => attribute.uri === '' || attribute.uri === 'http://schemas.openxmlformats.org/officeDocument/2006/relationships');
  const attribute = (name: string) => attributes.find(value => value.local === name)?.value;
  if (isStyles) {
    if (tag.local === 'font') font.open = true;
    else if (font.open) font.parts.push(`${tag.local}:${attribute('val') ?? attribute('theme') ?? ''}`);
    return unsupportedStyle(tag, attribute);
  }
  return !isStrings && unsupportedView(tag, attributes, attribute, isWorkbook);
}

function inspectPart(
  parser: import('saxes').SaxesParser<{ xmlns: true }>, xml: string,
  { isWorkbook, isSheet, isStyles, isStrings, isCore, isApp }: Record<string, boolean>,
) {
  let unsupported = false;
  const fontParts: string[] = [];
  const parents: string[] = [];
  let propertyText = '';
  const font = { open: false, parts: fontParts };
  const elements = isWorkbook ? workbookElements : isSheet ? sheetElements : isStyles ? styleElements : stringElements;
  parser.on('opentag', tag => {
    const parent = parents.at(-1);
    parents.push(tag.local);
    if (unsupported) return;
    const contentAttributes = Object.values(tag.attributes).filter(attribute => attribute.uri !== 'http://www.w3.org/2000/xmlns/');
    if (isCore) {
      const core = coreProperty(tag, parent, parents.length);
      if (core === 'stamp') propertyText = '';
      unsupported = core === 'stamp' ? !validStamp(contentAttributes, prefix => parser.resolve(prefix))
        : core !== 'root' || contentAttributes.length > 0;
      return;
    }
    if (isApp) {
      unsupported = unsupportedProperties(tag, parent, parents.length, contentAttributes.length);
      return;
    }
    if (tag.uri !== 'http://schemas.openxmlformats.org/spreadsheetml/2006/main' || !elements.has(tag.local)) { unsupported = true; return; }
    if (unsupportedAttributes(tag, contentAttributes)) unsupported = true;
    if (unsupportedElement(tag, { isStyles, isStrings, isWorkbook }, font)) unsupported = true;
  });
  parser.on('text', text => { if (isCore && parents.length === 2) propertyText += text; });
  parser.on('closetag', tag => {
    if (isStyles && tag.local === 'font') font.open = false;
    if (isCore && ['created', 'modified'].includes(tag.local) && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(propertyText) || !Number.isFinite(Date.parse(propertyText)))) unsupported = true;
    parents.pop();
  });
  parser.write(xml).close();
  if (isStyles && fontParts.length > 0 && fontParts.slice().sort().join('|') !== ['sz:11', 'color:1', 'name:Calibri', 'family:2', 'scheme:minor'].sort().join('|')) unsupported = true;
  return unsupported;
}

export async function hasUnsupportedMetadata(data: ArrayBuffer): Promise<boolean> {
  const [{ default: JSZip }, { SaxesParser }] = await Promise.all([import('jszip'), import('saxes')]);
  const archive = await JSZip.loadAsync(data);
  const supportedPart = /^(?:\[Content_Types\]\.xml|_rels\/\.rels|docProps\/(?:app|core)\.xml|xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|styles\.xml|sharedStrings\.xml|theme\/theme1\.xml|worksheets\/sheet\d+\.xml|worksheets\/_rels\/sheet\d+\.xml\.rels|tables\/table\d+\.xml))$/u;
  const unsupportedParts = Object.values(archive.files).some(entry => !entry.dir && !supportedPart.test(entry.name));
  if (unsupportedParts) return true;
  for (const entry of Object.values(archive.files)) {
    const isWorkbook = entry.name === 'xl/workbook.xml';
    const isSheet = /^xl\/worksheets\/sheet\d+\.xml$/u.test(entry.name);
    const isStyles = entry.name === 'xl/styles.xml', isStrings = entry.name === 'xl/sharedStrings.xml';
    const isCore = entry.name === 'docProps/core.xml', isApp = entry.name === 'docProps/app.xml';
    if (!isWorkbook && !isSheet && !isStyles && !isStrings && !isCore && !isApp) continue;
    const parser = new SaxesParser({ xmlns: true });
    if (inspectPart(parser, await entry.async('string'), { isWorkbook, isSheet, isStyles, isStrings, isCore, isApp })) return true;
  }
  return false;
}
