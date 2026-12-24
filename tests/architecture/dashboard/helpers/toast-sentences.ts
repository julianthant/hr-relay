import ts from "typescript";

export interface ToastSentence {
  readonly where: string;
  readonly text: string;
}

const RAISES = new Set(["toast", "added", "failed", "notSent", "notAdded"]);
const HOLE = "\u0000";

function sentencesOf(node: ts.Expression): readonly string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) return [node.head.text + node.templateSpans.map(span => HOLE + span.literal.text).join("")];
  if (ts.isConditionalExpression(node)) return [...sentencesOf(node.whenTrue), ...sentencesOf(node.whenFalse)];
  if (ts.isCallExpression(node) && node.expression.getText() === "toastSentence") return node.arguments.slice(1).flatMap(sentencesOf);
  return [];
}

function property(node: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  const found = node.properties.find(entry => ts.isPropertyAssignment(entry) && entry.name.getText() === name);
  return found !== undefined && ts.isPropertyAssignment(found) ? found.initializer : undefined;
}

function titleOf(node: ts.Node): ts.Expression | undefined {
  if (ts.isObjectLiteralExpression(node)) return property(node, "tone") === undefined ? undefined : property(node, "title");
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText() === "Notice") {
    const title = node.attributes.properties.find(entry => ts.isJsxAttribute(entry) && entry.name.getText() === "title");
    const value = title !== undefined && ts.isJsxAttribute(title) ? title.initializer : undefined;
    return value !== undefined && ts.isJsxExpression(value) ? value.expression : value as ts.StringLiteral | undefined;
  }
  if (!ts.isCallExpression(node)) return undefined;
  const called = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText();
  return RAISES.has(called) ? node.arguments[called === "notAdded" ? 1 : 0] : undefined;
}

export function toastSentencesIn(path: string, text: string): readonly ToastSentence[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: ToastSentence[] = [];
  const visit = (node: ts.Node): void => {
    const title = titleOf(node);
    if (title !== undefined) {
      const line = source.getLineAndCharacterOfPosition(title.getStart(source)).line + 1;
      found.push(...sentencesOf(title).map(sentence => ({ where: `${path}:${String(line)}`, text: sentence })));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

export function toastSentenceProblems({ where, text }: ToastSentence, max: number): readonly string[] {
  const written = text.replaceAll(HOLE, "");
  return [
    ...(written.length > max ? [`${where}: ${String(written.length)} characters, at most ${String(max)}: ${written}`] : []),
    ...(/\.$/u.test(text) ? [`${where}: ends with a full stop: ${written}`] : []),
    ...(/[.!?]\s/u.test(text) ? [`${where}: holds more than one sentence: ${written}`] : []),
  ];
}
